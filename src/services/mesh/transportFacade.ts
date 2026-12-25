// SPDX-License-Identifier: MIT
//
// Sprint 30 — Mesh Transport Facade (ADR 0013, Bucket II)
//
// Wires the pure engine (meshPacket / meshRelayQueue / meshRequestRouter)
// to the Capacitor plugin scaffold @praeventio/capacitor-mesh.
//
// Hy3-audit SOS delivery contract fix:
//   - `doStartMesh()` checks `MeshStartResult.ok` and aborts cleanly (without
//     attaching listeners or marking active) when `plugin.start()` fails.
//   - `sendLocal()` surfaces `deliveryConfidence` ('confirmed'|'believed'|'queued'|'unknown')
//     and `confirmedTo` (never claiming 'confirmed' without a real ACK).
//   - `deliveryStatus(packetId)` exposes whether a packet has been ACK-confirmed
//     ('confirmed'), is awaiting ACK ('pending'), or is unknown ('unknown').

import { Capacitor, type PluginListenerHandle } from '@capacitor/core';

import { Mesh } from '@praeventio/capacitor-mesh';
import type {
  MeshPlugin,
  MeshPeerInfo,
  MeshState,
} from '@praeventio/capacitor-mesh';

import { buildPacket, isAck, type MeshPacket } from './meshPacket';
import { signPacket, type MeshSigningKey } from './meshPacketSigner';
import type { MeshRelayQueue } from './meshRelayQueue';
import type { MeshRequestRouter } from './meshRequestRouter';
import { logger } from '../../utils/logger';

export type MeshDeliveryConfidence =
  | 'confirmed'
  | 'believed'
  | 'queued'
  | 'unknown';

export type PacketDeliveryStatus = 'confirmed' | 'pending' | 'unknown';

export interface SendLocalResult {
  enqueued: boolean;
  deliveredTo: string[];
  queued: string[];
  // Optional to stay structurally compatible with the pre-existing fakes of
  // `EdgeTransportLike` / `TransportFacade` elsewhere in the tree; every real
  // `TransportFacade.sendLocal` call fills both. Absent reads as "not confirmed".
  confirmedTo?: string[];
  deliveryConfidence?: MeshDeliveryConfidence;
}

export interface OriginatingSosStore {
  load(): Promise<MeshPacket[]>;
  save(packet: MeshPacket): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface TransportFacadeOptions {
  peerId: string;
  projectId: string;
  queue: MeshRelayQueue;
  router?: MeshRequestRouter;
  packetStore?: OriginatingSosStore;
  onPersistenceError?: () => void;
  /** Override for tests / DI. Defaults to the registered plugin. */
  plugin?: MeshPlugin;
  /** Override Capacitor.isNativePlatform() for tests. */
  isNativePlatform?: () => boolean;
  /** Reconciliation interval — defaults to 30s, mirror of ADR 0013. */
  reconcileIntervalMs?: number;
  /** Time allowed for a complete-packet ACK before requeue. */
  ackTimeoutMs?: number;
  /** Project key used to sign generated ACK packets when provisioned. */
  signingKey?: MeshSigningKey | null;
  /** Clock override for deterministic delivery tests. */
  now?: () => number;
  /** Hook invoked on every reconcile pass (UI badges, telemetry). */
  onReconcile?: (snapshot: TransportSnapshot) => void;
}

export interface TransportSnapshot {
  active: boolean;
  peers: MeshPeerInfo[];
  packetsRelayed: number;
  queueDepth: number;
  /** Whether we are running over native BLE or the web simulator. */
  platform: 'native' | 'web';
}

const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const DEFAULT_ACK_TIMEOUT_MS = 10_000;
const STORAGE_WAIT_MS = 500;
const MAX_CONFIRMED_IDS = 500;

async function waitForStorage<T>(operation: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Mesh storage wait expired')), STORAGE_WAIT_MS);
    void operation.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

type PendingDelivery = {
  peerIds: Set<string>;
};

export class TransportFacade {
  private readonly peerId: string;
  private readonly projectId: string;
  private readonly queue: MeshRelayQueue;
  private readonly router?: MeshRequestRouter;
  private readonly packetStore?: OriginatingSosStore;
  private readonly onPersistenceError?: () => void;
  private readonly plugin: MeshPlugin;
  private readonly platform: 'native' | 'web';
  private readonly reconcileIntervalMs: number;
  private readonly ackTimeoutMs: number;
  private readonly signingKey: MeshSigningKey | null;
  private readonly nowFn: () => number;
  private readonly onReconcile?: (snapshot: TransportSnapshot) => void;

  private listeners: PluginListenerHandle[] = [];
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private startPromise: Promise<void> | null = null;
  private pendingDeliveries = new Map<string, PendingDelivery>();
  private confirmedDeliveries = new Set<string>();
  // null reserves a packet in the batch, before its actual send begins.
  private relayInFlight = new Map<string, { peerId: string; ackReceived: boolean } | null>();
  private pendingAckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingWrites = new Map<string, Promise<void>>();

  constructor(opts: TransportFacadeOptions) {
    this.peerId = opts.peerId;
    this.projectId = opts.projectId;
    this.queue = opts.queue;
    this.router = opts.router;
    this.packetStore = opts.packetStore;
    this.onPersistenceError = opts.onPersistenceError;
    this.plugin = opts.plugin ?? (Mesh as unknown as MeshPlugin);
    const isNative = (opts.isNativePlatform ?? Capacitor.isNativePlatform)();
    this.platform = isNative ? 'native' : 'web';
    this.reconcileIntervalMs =
      opts.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.signingKey = opts.signingKey ?? null;
    this.nowFn = opts.now ?? Date.now;
    this.onReconcile = opts.onReconcile;
  }

  /**
   * Start the transport. Idempotent — calling twice is safe; the second
   * call is a no-op until `stopMesh()` is invoked.
   */
  async startMesh(): Promise<void> {
    if (this.active) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStartMesh().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStartMesh(): Promise<void> {
    if (this.active) return;
    if (!this.plugin) {
      throw new Error(
        'TransportFacade.startMesh: Mesh plugin is not available. ' +
          'Make sure @praeventio/capacitor-mesh is installed and registered.',
      );
    }
    if (this.packetStore) {
      try {
        for (const packet of await waitForStorage(this.packetStore.load())) {
          if (packet.type === 'sos' && packet.fromUid === this.peerId &&
            packet.projectId === this.projectId) this.queue.enqueueLocal(packet);
        }
      } catch {
        this.onPersistenceError?.();
      }
    }
    const startRes = await this.plugin.start({
      peerId: this.peerId,
      projectId: this.projectId,
    });
    if (startRes && startRes.ok === false) {
      logger.warn('transportFacade.startMesh.failed', {
        reason: startRes.reason,
        projectId: this.projectId,
      });
      throw new Error(`mesh_start_failed:${startRes.reason}`);
    }

    const onPacket = await this.plugin.addListener(
      'mesh:packet',
      (packet: MeshPacket) => {
        this.handleIncomingPacket(packet);
      },
    );
    const onPeerDiscovered = await this.plugin.addListener(
      'mesh:peer-discovered',
      (peer: MeshPeerInfo) => {
        void this.drainForPeer(peer.id);
      },
    );
    const onPeerLost = await this.plugin.addListener(
      'mesh:peer-lost',
      () => {
        // Peer loss is informational at the facade level.
      },
    );
    this.listeners = [onPacket, onPeerDiscovered, onPeerLost];

    this.active = true;
    this.reconcileTimer = setInterval(
      () => void this.reconcile(),
      this.reconcileIntervalMs,
    );
  }

  /**
   * Stop the transport, detach listeners, and clear timers. Idempotent.
   */
  async stopMesh(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    if (!this.active) return;
    this.active = false;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const handle of this.listeners) {
      try {
        await handle.remove();
      } catch {
        /* listener already gone */
      }
    }
    this.listeners = [];
    this.clearPendingDeliveries();
    this.confirmedDeliveries.clear();
    try {
      await this.plugin.stop();
    } catch {
      /* plugin already stopped */
    }
  }

  /**
   * Query whether `packetId` has received a real ACK (`'confirmed'`), is
   * currently awaiting ACK (`'pending'`), or is unknown (`'unknown'`).
   */
  deliveryStatus(packetId: string): PacketDeliveryStatus {
    if (this.confirmedDeliveries.has(packetId)) return 'confirmed';
    if (this.pendingDeliveries.has(packetId)) return 'pending';
    return 'unknown';
  }

  /**
   * Inject a locally-generated packet: enqueue it in the relay queue
   * AND fan it out to every known peer over the transport now.
   */
  async sendLocal(packet: MeshPacket): Promise<SendLocalResult> {
    const enqRes = this.queue.enqueueLocal(packet);
    const lifecycle = this.relayInFlight;
    if (enqRes.added && this.packetStore && packet.type === 'sos' &&
      packet.fromUid === this.peerId && packet.projectId === this.projectId) {
      lifecycle.set(packet.id, null);
      const write = this.packetStore.save(packet).catch(() => this.onPersistenceError?.());
      this.pendingWrites.set(packet.id, write);
      void write.then(() => this.pendingWrites.delete(packet.id));
      try {
        await waitForStorage(write);
      } catch {
        this.onPersistenceError?.();
      } finally {
        lifecycle.delete(packet.id);
      }
    }
    if (!enqRes.added) {
      return {
        enqueued: false,
        deliveredTo: [],
        queued: [],
        confirmedTo: [],
        deliveryConfidence: 'unknown',
      };
    }
    if (!this.active || this.relayInFlight !== lifecycle) {
      return {
        enqueued: true,
        deliveredTo: [],
        queued: [],
        confirmedTo: [],
        deliveryConfidence: 'queued',
      };
    }
    const sendRes = await this.plugin.send(packet);
    if (this.active && this.relayInFlight === lifecycle) {
      for (const peerId of sendRes.deliveredTo) {
        this.trackPendingDelivery(packet.id, peerId);
      }
    }

    const confirmedTo = Array.isArray(sendRes.confirmedTo) ? sendRes.confirmedTo : [];
    const isConfirmed =
      this.confirmedDeliveries.has(packet.id) ||
      (sendRes.deliveryConfidence === 'confirmed' && confirmedTo.length > 0);
    const deliveryConfidence: MeshDeliveryConfidence = isConfirmed
      ? 'confirmed'
      : sendRes.deliveredTo.length > 0
        ? 'believed'
        : 'queued';

    return {
      enqueued: true,
      deliveredTo: sendRes.deliveredTo,
      queued: sendRes.queued,
      confirmedTo: isConfirmed ? confirmedTo : [],
      deliveryConfidence,
    };
  }

  async reconcile(): Promise<TransportSnapshot> {
    this.queue.cleanup();
    const snap = await this.readState();
    this.onReconcile?.(snap);
    return snap;
  }

  async snapshot(): Promise<TransportSnapshot> {
    return this.readState();
  }

  private async readState(): Promise<TransportSnapshot> {
    let pluginState: MeshState;
    try {
      pluginState = await this.plugin.getState();
    } catch {
      pluginState = { active: false, peers: [], packetsRelayed: 0 };
    }
    return {
      active: pluginState.active,
      peers: pluginState.peers,
      packetsRelayed: pluginState.packetsRelayed,
      queueDepth: this.queue.size(),
      platform: this.platform,
    };
  }

  private async drainForPeer(peerId: string): Promise<void> {
    const inFlight = this.relayInFlight;
    const { toSend } = this.queue.drainForPeer(peerId, 50, (id) =>
      !inFlight.has(id) && !this.pendingDeliveries.get(id)?.peerIds.has(peerId),
    );
    for (const packet of toSend) inFlight.set(packet.id, null);
    for (const packet of toSend) {
      try {
        if (!this.active || this.relayInFlight !== inFlight ||
          !this.queue.snapshot().some((queued) => queued.id === packet.id)) continue;
        const attempt = { peerId, ackReceived: false };
        inFlight.set(packet.id, attempt);
        const result = await this.plugin.send(packet);
        if (this.active && this.relayInFlight === inFlight && result.deliveredTo.includes(peerId) &&
          this.queue.snapshot().some((queued) => queued.id === packet.id)) {
          if (attempt.ackReceived) {
            this.confirmDelivery(packet.id);
          } else {
            this.trackPendingDelivery(packet.id, peerId);
          }
        }
      } catch {
        // The original packet remains eligible for the next encounter.
      } finally {
        inFlight.delete(packet.id);
      }
    }
  }

  // ---------------------------------------------------------------------------

  private handleIncomingPacket(packet: MeshPacket): void {
    void (async () => {
      const result = await this.queue.receive([packet]);
      const acceptedIds = new Set([
        ...result.forLocal.map((item) => item.id),
        ...result.enqueued.map((item) => item.id),
      ]);
      const untrusted = result.untrusted.some((item) => item.id === packet.id);

      if (isAck(packet)) {
        if (result.forLocal.some((item) => item.id === packet.id)) {
          this.handleDeliveryAck(packet);
        }
        return;
      }

      if (
        packet.fromUid !== this.peerId &&
        acceptedIds.has(packet.id) &&
        !untrusted
      ) {
        void this.sendReceiptAck(packet);
      }
      if (this.router && result.forLocal.length > 0) {
        void this.router.processIncomingPackets(result.forLocal);
      }
    })();
  }

  private async sendReceiptAck(packet: MeshPacket): Promise<void> {
    const previousHop = packet.relayedBy.at(-1) ?? packet.fromUid;
    if (previousHop === this.peerId) return;
    const base = buildPacket({
      type: 'ack',
      fromUid: this.peerId,
      toUid: previousHop,
      bornAtMs: this.nowFn(),
      payload: {
        ackedPacketId: packet.id,
        confirmedBy: this.peerId,
      },
    });
    let ack = base;
    if (this.signingKey) {
      try {
        const signature = await signPacket(base, this.signingKey);
        ack = { ...base, ...signature };
      } catch {
        return;
      }
    }
    try {
      await this.plugin.send(ack);
    } catch {
      // The original packet remains in the relay queue if its own ACK is absent.
    }
  }

  private handleDeliveryAck(packet: MeshPacket): void {
    if (packet.toUid !== this.peerId) return;
    const payload = packet.payload as {
      ackedPacketId?: unknown;
      confirmedBy?: unknown;
    };
    if (
      typeof payload.ackedPacketId !== 'string' ||
      payload.confirmedBy !== packet.fromUid
    ) {
      return;
    }
    const pending = this.pendingDeliveries.get(payload.ackedPacketId);
    if (pending?.peerIds.has(packet.fromUid)) {
      this.confirmDelivery(payload.ackedPacketId);
      return;
    }
    const attempt = this.relayInFlight.get(payload.ackedPacketId);
    if (attempt?.peerId === packet.fromUid) attempt.ackReceived = true;
  }

  private confirmDelivery(packetId: string): void {
    this.clearPending(packetId);
    this.confirmedDeliveries.add(packetId);
    while (this.confirmedDeliveries.size > MAX_CONFIRMED_IDS) {
      const oldest = this.confirmedDeliveries.values().next().value;
      if (oldest === undefined) break;
      this.confirmedDeliveries.delete(oldest);
    }
    const packet = this.queue.snapshot().find((item) => item.id === packetId);
    this.queue.markDelivered(packetId);
    const store = this.packetStore;
    if (store && packet?.type === 'sos' && packet.fromUid === this.peerId &&
      packet.projectId === this.projectId) {
      void Promise.resolve(this.pendingWrites.get(packetId))
        .then(() => store.remove(packetId))
        .catch(() => this.onPersistenceError?.());
    }
  }

  private trackPendingDelivery(packetId: string, peerId: string): void {
    const current = this.pendingDeliveries.get(packetId);
    const peerIds = current?.peerIds ?? new Set<string>();
    peerIds.add(peerId);
    this.pendingDeliveries.set(packetId, { peerIds });
    this.clearPendingTimer(packetId);
    this.pendingAckTimers.set(
      packetId,
      setTimeout(() => this.clearPending(packetId), this.ackTimeoutMs),
    );
  }

  private clearPending(packetId: string): void {
    this.clearPendingTimer(packetId);
    this.pendingDeliveries.delete(packetId);
  }

  private clearPendingTimer(packetId: string): void {
    const timer = this.pendingAckTimers.get(packetId);
    if (timer) clearTimeout(timer);
    this.pendingAckTimers.delete(packetId);
  }

  private clearPendingDeliveries(): void {
    for (const packetId of this.pendingDeliveries.keys()) {
      this.clearPendingTimer(packetId);
    }
    this.pendingDeliveries.clear();
    this.relayInFlight = new Map();
  }
}

export async function startMesh(
  peerId: string,
  projectId: string,
  queue: MeshRelayQueue,
  router?: MeshRequestRouter,
  extra?: Partial<TransportFacadeOptions>,
): Promise<TransportFacade> {
  const facade = new TransportFacade({
    peerId,
    projectId,
    queue,
    router,
    ...(extra ?? {}),
  });
  await facade.startMesh();
  return facade;
}
