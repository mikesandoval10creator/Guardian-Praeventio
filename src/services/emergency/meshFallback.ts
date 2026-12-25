// SPDX-License-Identifier: MIT
//
// Sprint 33 — Audit wire W10: emergency offline → mesh rebroadcast
// (ADR 0013, Mesh Information Relay).
//
// Hy3-audit SOS delivery contract fix:
// `EnqueueOutboundResult` now exposes `confirmed: boolean` (true ONLY when
// `deliveryConfidence === 'confirmed'`) and `deliveryConfidence` so callers
// never treat an unconfirmed best-effort send as delivered to a supervisor.

import type { MeshPacket } from '../mesh/meshPacket';
import { buildSignedPacket } from '../mesh/meshPacket';
import { getMeshSigningKeyDetailed } from '../mesh/meshKeyStore';
import type {
  MeshDeliveryConfidence,
  TransportFacade,
} from '../mesh/transportFacade';
import { logger } from '../../utils/logger';

let activeFacade: TransportFacade | null = null;

export function registerMeshTransport(facade: TransportFacade | null): void {
  activeFacade = facade;
}

export interface SosFallbackPayload {
  projectId: string;
  emergencyType: string;
  uid: string;
  triggeredAtMs: number;
  /** Same logical activation ID as the durable HTTP outbox. */
  clientEventId?: string;
}

export interface EnqueueOutboundResult {
  enqueued: boolean;
  /** true ONLY when the transport confirmed a real ACK (deliveryConfidence === 'confirmed'). */
  confirmed: boolean;
  deliveryConfidence?: MeshDeliveryConfidence;
  /** Razón cuando enqueued=false. Útil para logger + telemetría. */
  reason?: 'no-transport' | 'transport-error' | 'queue-rejected';
  packetId?: string;
}

export async function enqueueOutbound(
  payload: SosFallbackPayload,
): Promise<EnqueueOutboundResult> {
  if (!activeFacade) {
    return { enqueued: false, confirmed: false, reason: 'no-transport' };
  }

  const sosPayload = {
    workerUid: payload.uid,
    location: { lat: 0, lng: 0, accuracyM: -1 },
    capturedAtMs: payload.triggeredAtMs,
    triggerReason: mapTriggerReason(payload.emergencyType),
    projectId: payload.projectId,
    ...(payload.clientEventId ? { clientEventId: payload.clientEventId } : {}),
  };

  try {
    const keyResult = await getMeshSigningKeyDetailed(payload.projectId);
    const signingKey = keyResult.status === 'ok' ? keyResult.key : null;
    if (keyResult.status !== 'ok') {
      logger.warn('mesh_sos_signing_key_unavailable', {
        projectId: payload.projectId,
        status: keyResult.status,
      });
    }
    const packet: MeshPacket = await buildSignedPacket(
      {
        type: 'sos',
        fromUid: payload.uid,
        toUid: 'broadcast',
        payload: sosPayload,
        bornAtMs: Date.now(),
        projectId: payload.projectId,
      },
      signingKey,
    );
    const res = await activeFacade.sendLocal(packet);
    if (!res.enqueued) {
      return {
        enqueued: false,
        confirmed: false,
        deliveryConfidence: res.deliveryConfidence,
        reason: 'queue-rejected',
        packetId: packet.id,
      };
    }
    return {
      enqueued: true,
      confirmed: res.deliveryConfidence === 'confirmed',
      deliveryConfidence: res.deliveryConfidence,
      packetId: packet.id,
    };
  } catch {
    return { enqueued: false, confirmed: false, reason: 'transport-error' };
  }
}

function mapTriggerReason(
  emergencyType: string,
): 'fall_detected' | 'manual' | 'man_down_timeout' | 'no_response' {
  const t = emergencyType.toLowerCase();
  if (t === 'fall' || t === 'fall_detected') return 'fall_detected';
  if (t === 'man_down' || t === 'man_down_timeout') return 'man_down_timeout';
  if (t === 'no_response') return 'no_response';
  return 'manual';
}

/** Test-only: limpia el facade registrado entre tests. */
export function __resetForTests(): void {
  activeFacade = null;
}
