/**
 * Guardian Praeventio — Sprint 14 SOSButton.
 *
 * Floating bottom-center SOS button, only visible when the app is in
 * emergency mode (`useAppMode().mode === 'emergency'`). Uses a 3-second
 * long-press confirmation pattern to avoid accidental triggers — pure
 * `pointerdown`/`pointerup` (no touch/mouse pair, modern Capacitor-WebView
 * supports PointerEvents). The visual ring fills as the user holds.
 *
 * Confirmation pipeline:
 *   1. `navigator.geolocation.getCurrentPosition` (5s timeout, high-accuracy).
 *   2. POST `/api/emergency/sos` (or absolute HTTPS origin on native APK)
 *      with `{type, uid, projectId, geo, timestamp}`.
 *   3. Spanish toast on verified JSON `delivered: true`:
 *      "Alerta enviada — supervisores notificados".
 *   4. On HTTP/network failure or unverified non-JSON response (e.g. WebView
 *      SPA HTML 200 fallback), enqueue into the offline outbox with the same
 *      `clientEventId` and fall back to `tel:` deeplink so the worker can
 *      still raise help even when the data path is degraded.
 *
 * The button intentionally lives OUTSIDE the EmergencyOverlay tree because
 * the overlay is a full-screen takeover with its own action surface —
 * SOSButton is the *trigger* that workers tap when overlay-driven autotrigger
 * has not yet fired (e.g., a near-miss, a coworker injury they want to
 * escalate manually).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { useAppMode } from '../../contexts/AppModeContext';
import { useProject } from '../../contexts/ProjectContext';
import { useFirebase } from '../../contexts/FirebaseContext';
import { logger } from '../../utils/logger';
// 16th wave (Bucket B) analytics: catalog row 66 — wire
// `emergency.sos.triggered` at the moment the long-press confirmed and the
// payload was committed (i.e. the request was issued). The catalog row
// requires the SOS ring buffer in Sentry breadcrumbs to discriminate
// trigger source (long-press here) from auto-detection paths.
import { analytics } from '../../services/analytics';
// Ticket "PII (uid) crudo en analytics": the catalog declares role_hash as a
// sha256 hex, never the raw value. `userIdHash` is the salted digest the
// analytics layer already uses (ComiteParitario uses the same helper).
import { userIdHash } from '../../services/analytics/adapter';
// Ticket "import() dinámico en path crítico": the auth header is needed on
// EVERY SOS attempt. A dynamic import here means a cold cache pays a chunk
// download before the request leaves the device — exactly the wrong moment to
// add latency. Static import: the module ships in the main bundle.
import { apiAuthHeader } from '../../lib/apiAuth';
import type { SosEvent } from '../../services/emergency/sosOutbox';
import { randomId } from '../../utils/randomId';
// Ticket "tel: depende de plataforma": dialing goes through an adapter so a
// Capacitor WebView hands the URI to the OS instead of swallowing it.
import { dialPhone, resolveDialDependencies } from '../../services/emergency/telDialer';
// Ticket "fallback tel: depende de selectedProject?.phone": a project without a
// phone used to leave the worker with no number at all.
import {
  formatEmergencyInstruction,
  resolveEmergencyContact,
} from '../../services/emergency/emergencyContact';
import { nativeManDownApiOrigin } from '../../services/mobile/nativeManDownClient';

const HOLD_MS = 3_000;
const GEO_TIMEOUT_MS = 5_000;
// Hard deadline for the SOS POST: if the server stalls (e.g. Firestore
// outage with no express-async-errors forwarding in older deploys), the
// worker should fall through to the tel: deeplink within this window
// rather than waiting indefinitely.  7 s is short enough to feel fast
// but long enough for a slow mobile data connection to succeed.
const SOS_FETCH_TIMEOUT_MS = 7_000;
// Ticket "Toast timer no cancelable": the toast auto-dismiss timer must be
// cancellable so unmounting does not update state on an unmounted component.
const TOAST_TTL_MS = 4_000;
const SOS_ENDPOINT_PATH = '/api/emergency/sos';

/**
 * Detect whether the bundle is running inside a native Capacitor WebView
 * (supports Capacitor v4+ `isNativePlatform()` and legacy v3 `window.Capacitor.isNative`).
 */
export function isNativeCapacitorRuntime(): boolean {
  try {
    if (typeof Capacitor?.isNativePlatform === 'function' && Capacitor.isNativePlatform()) {
      return true;
    }
  } catch {
    // Fall through to legacy global check.
  }
  if (typeof window !== 'undefined') {
    const cap = (window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean; isNative?: boolean };
    }).Capacitor;
    if (typeof cap?.isNativePlatform === 'function' && cap.isNativePlatform()) return true;
    if (cap?.isNative === true) return true;
  }
  return false;
}

/**
 * Resolve the SOS POST URL.
 *
 * Why: in an Android APK without `server.url`, the WebView serves the SPA from
 * `https://localhost`, so a relative `/api/emergency/sos` resolves to the local
 * WebView catch-all (`200 text/html` index.html) and never leaves the device.
 * On native runtimes we therefore require an absolute HTTPS origin (via
 * `nativeManDownApiOrigin()`), returning `null` if none is valid so the caller
 * fails honestly and queues the SOS instead of silently hitting localhost.
 * On same-origin web, the relative path `/api/emergency/sos` is preserved.
 */
export function resolveSosEndpointUrl(opts?: {
  isNative?: boolean;
  apiOrigin?: string | null;
}): string | null {
  const native = opts?.isNative ?? isNativeCapacitorRuntime();
  if (!native) return SOS_ENDPOINT_PATH;
  const origin = opts && 'apiOrigin' in opts ? opts.apiOrigin : nativeManDownApiOrigin();
  if (!origin) return null;
  return `${origin.replace(/\/+$/, '')}${SOS_ENDPOINT_PATH}`;
}

/**
 * Identity of one manual SOS attempt. It must be created before the initial
 * POST so a lost response can safely transition to the outbox without
 * changing the Idempotency-Key.
 */
export function createSosClientEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  // Preserve a distinct key in legacy runtimes without Web Crypto instead of
  // using a timestamp-only identity that can collide within the same millisecond.
  return `sos-${randomId()}`;
}

interface GeoPoint {
  lat: number;
  lng: number;
}

type SosRequestBody = {
  type: 'sos';
  uid: string;
  projectId: string | null;
  geo: GeoPoint | null;
  timestamp: string;
  /**
   * NOTE: this body is part of an IDEMPOTENCY CONTRACT, not just a payload.
   * The outbox replay (`sosOutboxClient.sendSos`) reconstructs it from the
   * stored `SosEvent`, and the server fingerprints the WHOLE body for the
   * `Idempotency-Key`. Any field added here must be added there too, or the
   * replay is no longer recognised as a replay (it becomes a second alert).
   *
   * The location uncertainty is NOT a wire field on purpose: the server
   * already derives it from `geo == null` (`hasGeo: validatedGeo !== null`)
   * and the supervisor email renders "Sin ubicación GPS reportada".
   */
};

/** Build the audited SOS request shared by the initial POST and its replay key. */
export function buildSosRequest(
  clientEventId: string,
  authHeader: string | null,
  body: SosRequestBody,
): Pick<RequestInit, 'method' | 'headers' | 'body'> & { headers: Record<string, string> } {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': clientEventId,
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: JSON.stringify(body),
  };
}

type SosAttemptResult =
  | { kind: 'delivered' }
  | { kind: 'zero_reach' }
  | { kind: 'unverified'; queued: boolean; queueError?: unknown }
  | { kind: 'transport_failure'; error: unknown; queued: boolean; queueError?: unknown };

/**
 * Classify a 2xx response from `POST /api/emergency/sos`.
 *
 * `src/server/routes/emergency.ts` always responds with JSON containing
 * `delivered: boolean`. A 2xx `text/html` body (such as the Capacitor WebView
 * SPA fallback on `https://localhost`), an unreadable body, or JSON lacking
 * the boolean `delivered` field CANNOT be treated as `delivered` — doing so
 * falsely reassures the worker ("supervisores notificados") when no SOS ever
 * reached the server.
 *
 * Outcomes:
 *   - `delivered: true`                   -> `'delivered'`
 *   - `delivered: false`                  -> `'zero_reach'` (recorded server-side, no responder reached)
 *   - non-JSON / non-application-json CT /
 *     unparseable body / missing boolean
 *     `delivered`                         -> `'unverified'` (contractWarning: true; caller must enqueue + fallback)
 */
export async function classifySosResponse(response: {
  headers?: { get?: (name: string) => string | null } | null;
  json?: () => Promise<unknown>;
}): Promise<{ kind: 'delivered' | 'zero_reach' | 'unverified'; contractWarning: boolean }> {
  const contentType =
    typeof response.headers?.get === 'function'
      ? response.headers.get('content-type')
      : null;
  if (contentType !== null && !contentType.toLowerCase().includes('application/json')) {
    return { kind: 'unverified', contractWarning: true };
  }
  if (typeof response.json !== 'function') {
    return { kind: 'unverified', contractWarning: true };
  }
  try {
    const parsed = await response.json();
    if (!parsed || typeof parsed !== 'object') {
      return { kind: 'unverified', contractWarning: true };
    }
    const delivered = (parsed as { delivered?: unknown }).delivered;
    if (delivered === true) return { kind: 'delivered', contractWarning: false };
    if (delivered === false) return { kind: 'zero_reach', contractWarning: false };
    return { kind: 'unverified', contractWarning: true };
  } catch {
    return { kind: 'unverified', contractWarning: true };
  }
}

/**
 * Submit one SOS attempt and durably queue transport failures or unverified
 * responses (e.g. WebView SPA HTML 200) using the same `clientEventId` sent on
 * the first POST. This preserves idempotency when the server commits but its
 * response is lost, while ensuring a non-API response is never falsely treated
 * as delivered.
 */
export async function submitSosAttempt(input: {
  clientEventId: string;
  authHeader: string | null;
  body: SosRequestBody;
  fetcher: (url: string, init: RequestInit) => Promise<Response>;
  enqueue?: (event: SosEvent) => Promise<void>;
  isNative?: boolean;
  apiOrigin?: string | null;
}): Promise<SosAttemptResult> {
  const enqueueAttempt = async (): Promise<{ queued: boolean; queueError?: unknown }> => {
    let queued = false;
    let queueError: unknown;
    if (input.body.projectId && input.enqueue) {
      try {
        // The server fingerprints the full request body for this key. Build
        // the outbox event from that same snapshot so uid, geo and timestamp
        // cannot drift between a lost-response retry and the initial POST.
        await input.enqueue({
          clientEventId: input.clientEventId,
          workerUid: input.body.uid,
          reason: 'manual_button',
          projectId: input.body.projectId,
          coords: input.body.geo ?? undefined,
          occurredAt: input.body.timestamp,
        });
        queued = true;
      } catch (err) {
        queueError = err;
      }
    }
    return queueError !== undefined ? { queued, queueError } : { queued };
  };

  let response: Response;
  try {
    const endpointUrl = resolveSosEndpointUrl({
      ...(input.isNative !== undefined ? { isNative: input.isNative } : {}),
      ...('apiOrigin' in input ? { apiOrigin: input.apiOrigin } : {}),
    });
    if (!endpointUrl) {
      throw new Error('missing_native_sos_origin');
    }
    response = await input.fetcher(
      endpointUrl,
      buildSosRequest(input.clientEventId, input.authHeader, input.body),
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    const queueResult = await enqueueAttempt();
    return {
      kind: 'transport_failure',
      error,
      ...queueResult,
    };
  }

  const classified = await classifySosResponse(
    response as unknown as {
      headers?: { get?: (name: string) => string | null } | null;
      json?: () => Promise<unknown>;
    },
  );
  if (classified.kind === 'unverified') {
    logger.warn('SOSButton: 2xx SOS response did not satisfy JSON contract; treating as unverified and queueing', {
      status: (response as { status?: number }).status,
    });
    const queueResult = await enqueueAttempt();
    return { kind: 'unverified', ...queueResult };
  }
  return classified.kind === 'zero_reach' ? { kind: 'zero_reach' } : { kind: 'delivered' };
}

/**
 * Ticket "captureGeo no abortable ni validado".
 *
 * A malformed position is worse than no position: the supervisor would be
 * dispatched to coordinates that do not exist. The device coordinates are
 * validated before they reach the wire, and an invalid reading is treated as
 * "no position" so the human fallback takes over.
 */
export function isValidGeoPoint(value: unknown): value is GeoPoint {
  if (!value || typeof value !== 'object') return false;
  const { lat, lng } = value as { lat?: unknown; lng?: unknown };
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90) return false;
  if (lng < -180 || lng > 180) return false;
  return true;
}

async function captureGeo(): Promise<GeoPoint | null> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return null;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const point: GeoPoint = {
          lat: Number(pos.coords.latitude.toFixed(5)),
          lng: Number(pos.coords.longitude.toFixed(5)),
        };
        // An out-of-range or non-finite reading is treated as "no position":
        // the worker must be told, not misdirected.
        resolve(isValidGeoPoint(point) ? point : null);
      },
      () => resolve(null),
      // The read is bounded: a device that never answers must not hold the
      // SOS hostage.
      { enableHighAccuracy: true, timeout: GEO_TIMEOUT_MS, maximumAge: 0 },
    );
  });
}

/**
 * Pure helper — exported for unit testing the long-press timing without
 * needing to mount the React tree. Returns whether `holdMs` elapsed
 * between `down` and `up`.
 */
export function isLongPress(downMs: number, upMs: number, holdMs: number = HOLD_MS): boolean {
  return upMs - downMs >= holdMs;
}

/**
 * Ticket "Race de doble fireSOS en hold repetido".
 *
 * `submitting` only flips to true once `fireSOS` starts, which is three
 * seconds after the press began. A second `pointerdown` inside that window
 * scheduled a SECOND `fireSOS`: two POSTs, two `tel:` dials, two outbox
 * entries. The guard must therefore be a ref that flips the moment the hold
 * is scheduled, not the React state that only flips later.
 */
export function shouldScheduleHold(state: {
  holdScheduled: boolean;
  submitting: boolean;
}): boolean {
  if (state.submitting) return false;
  return !state.holdScheduled;
}

/**
 * Ticket "captureGeo no abortable ni validado".
 *
 * When the device cannot report a position, the worker is told so explicitly
 * and the human fallback is prioritized over the offline queue: a queued SOS
 * without coordinates is worth less than a phone call that reaches a human.
 */
export function shouldPrioritizeHumanFallback(input: {
  geo: GeoPoint | null;
  delivered: boolean;
  queued: boolean;
}): boolean {
  if (input.delivered) return false;
  return input.geo === null || !input.queued;
}

export function SOSButton(): React.ReactElement | null {
  const { mode } = useAppMode();
  const { selectedProject } = useProject();
  const { user } = useFirebase();
  const [pressing, setPressing] = useState(false);
  const [progress, setProgress] = useState(0); // 0..1
  const [submitting, setSubmitting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const downAtRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Ticket "Race de doble fireSOS en hold repetido": flips when the hold is
  // scheduled, so a second press inside the 3s window cannot schedule again.
  const holdScheduledRef = useRef(false);
  // Ticket "Toast timer no cancelable en desmontaje": the auto-dismiss timer
  // is tracked so unmount can cancel it.
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);

  const showToast = useCallback((text: string): void => {
    if (unmountedRef.current) return;
    setToast(text);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      if (!unmountedRef.current) setToast(null);
    }, TOAST_TTL_MS);
  }, []);

  const cancelHold = useCallback((): void => {
    setPressing(false);
    setProgress(0);
    downAtRef.current = 0;
    holdScheduledRef.current = false;
    if (rafRef.current != null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  }, []);

  /**
   * Tickets "tel: depende de plataforma" + "fallback tel: depende de
   * selectedProject?.phone": reach a human through the platform adapter, and
   * when there is no number to dial, return an explicit instruction instead
   * of a toast that leaves the worker without a channel.
   */
  const reachAHuman = useCallback(
    (opts: { geo: GeoPoint | null }): { dialed: boolean; instruction: string | null } => {
      const resolution = resolveEmergencyContact({
        projectPhone: selectedProject?.phone ?? null,
        geo: opts.geo,
      });
      if (resolution.contact) {
        const outcome = dialPhone(resolution.contact.number, resolveDialDependencies()).outcome;
        if (outcome !== 'unavailable') {
          return { dialed: true, instruction: null };
        }
      }
      return { dialed: false, instruction: formatEmergencyInstruction(resolution.regional) };
    },
    [selectedProject],
  );

  const fireSOS = useCallback(async (): Promise<void> => {
    setSubmitting(true);
    // One identity for the complete attempt: initial POST and offline outbox.
    // If the server accepted the SOS but the response was lost, the retry
    // must replay the same idempotent request instead of creating a duplicate.
    const clientEventId = createSosClientEventId();
    // Hoisted so the catch can attach the captured location to the queued SOS.
    let geo: GeoPoint | null = null;
    try {
      geo = await captureGeo();
      // §2.20 (2026-05-23) — usar apiAuthHeader unified (prefiere E2E
      // header en MODE=test, cae a Bearer del idToken en producción).
      // SOSButton es vidas-críticas: el botón debe funcionar incluso si
      // el user está anónimo (sin auth) → no tiramos si authHeader es null.
      // Static import (ticket "import() dinámico en path crítico"): a dynamic
      // import here would download a chunk exactly when the worker needs the
      // request to leave the device.
      const authHeader = await apiAuthHeader();
      const projectId = selectedProject?.id ?? null;
      const body: SosRequestBody = {
        type: 'sos' as const,
        // The server derives identity from verifyAuth, not this field. Keep a
        // stable wire value for anonymous attempts so an outbox replay has the
        // exact same idempotency fingerprint.
        uid: user?.uid ?? 'anonymous',
        projectId,
        geo,
        timestamp: new Date().toISOString(),
      };
      const attempt = await submitSosAttempt({
        clientEventId,
        authHeader,
        body,
        // 7-second hard timeout: abort a stalled request so the worker reaches
        // the offline/tel fallback rather than waiting indefinitely.
        fetcher: async (url, init) => {
          const abortCtrl = new AbortController();
          const abortTimer = setTimeout(() => abortCtrl.abort(), SOS_FETCH_TIMEOUT_MS);
          try {
            return await fetch(url, { ...init, signal: abortCtrl.signal });
          } finally {
            clearTimeout(abortTimer);
          }
        },
        enqueue: async (event) => {
          const { enqueueSos } = await import('../../services/emergency/sosOutboxClient');
          await enqueueSos(event);
        },
      });

      if (attempt.kind === 'transport_failure' || attempt.kind === 'unverified') {
        if (attempt.kind === 'transport_failure') {
          logger.warn('SOSButton: /api/emergency/sos failed; queueing offline + tel: fallback', {
            err: attempt.error,
          });
        } else {
          logger.warn('SOSButton: unverified non-JSON SOS response; queued offline + tel: fallback', {
            queued: attempt.queued,
          });
        }
        if (attempt.queueError !== undefined) {
          logger.error('SOSButton: failed to queue offline SOS', { qerr: attempt.queueError });
        }
        // Tickets "tel: depende de plataforma" + "fallback tel: depende de
        // selectedProject?.phone": dial through the adapter, and when there is
        // no number to dial, say so in the toast instead of pretending.
        const human = reachAHuman({ geo });
        if (human.dialed) {
          return;
        }
        if (attempt.kind === 'unverified') {
          showToast(
            attempt.queued
              ? `No se pudo confirmar la entrega al servidor: tu alerta quedó en cola para reenvío. ${human.instruction ?? ''}`.trim()
              : `No se pudo confirmar la entrega al servidor — contacta al supervisor. ${human.instruction ?? ''}`.trim(),
          );
          return;
        }
        if (attempt.queued) {
          showToast(
            `Sin red: tu alerta quedó en cola y se reenviará al recuperar señal. ${human.instruction ?? ''}`.trim(),
          );
        } else {
          showToast(
            `No se pudo enviar la alerta — contacta al supervisor. ${human.instruction ?? ''}`.trim(),
          );
        }
        return;
      }

      // Analytics: the SOS was accepted and recorded even if no responder was
      // reached. Never show the success toast for a zero-reach result.
      try {
        // Ticket "PII (uid) crudo en analytics": the catalog declares
        // role_hash as a sha256 hex, never the raw uid. `userIdHash` is the
        // salted digest the analytics layer already uses elsewhere.
        const roleHash = await userIdHash(user?.uid ?? 'anonymous');
        void analytics.track('emergency.sos.triggered', {
          sos_type: 'unknown',
          trigger_source: 'long_press',
          role_hash: roleHash,
        });
      } catch { /* analytics must never break user flow */ }
      if (attempt.kind === 'zero_reach') throw new Error('sos_not_delivered');
      showToast('Alerta enviada — supervisores notificados');
    } catch (err) {
      // Transport/HTTP failures and unverified responses are queued by
      // submitSosAttempt and return above. This catch handles setup failures
      // and the explicit zero-reach response. A zero-reach SOS is already
      // recorded server-side; re-POSTing would duplicate it, so do NOT enqueue
      // — reach a human directly via tel:.
      const zeroReach = err instanceof Error && err.message === 'sos_not_delivered';
      logger.warn(
        zeroReach
          ? 'SOSButton: SOS recorded but reached no responder; tel: fallback (no re-enqueue)'
          : 'SOSButton: SOS setup failed; queueing offline + tel: fallback',
        { err },
      );
      // Preserve an SOS that failed before the request could be handled by the
      // submit helper. The outbox retains it and dead-letters after max retries.
      const projectId = selectedProject?.id;
      let queued = false;
      if (!zeroReach && projectId) {
        try {
          const { enqueueSos } = await import('../../services/emergency/sosOutboxClient');
          await enqueueSos({
            clientEventId,
            workerUid: user?.uid ?? 'anonymous',
            reason: 'manual_button',
            projectId,
            coords: geo ? { lat: geo.lat, lng: geo.lng } : undefined,
            occurredAt: new Date().toISOString(),
          });
          queued = true;
        } catch (qerr) {
          logger.error('SOSButton: failed to queue offline SOS', { qerr });
        }
      }
      // Ticket "captureGeo no abortable ni validado": without coordinates the
      // queued retry is worth less than a human reached now.
      const prioritizeHuman = shouldPrioritizeHumanFallback({
        geo,
        delivered: false,
        queued,
      });
      if (prioritizeHuman) {
        const human = reachAHuman({ geo });
        if (human.dialed) return;
        if (zeroReach) {
          showToast(
            `Alerta registrada, pero sin confirmar a un responder. ${human.instruction ?? ''}`.trim(),
          );
          return;
        }
      }
      if (zeroReach) {
        showToast('Alerta registrada, pero sin confirmar a un responder — contacta directo a tu supervisor.');
      } else if (queued) {
        showToast('Sin red: tu alerta quedó en cola y se reenviará al recuperar señal.');
      } else {
        showToast('No se pudo enviar la alerta — contacta al supervisor.');
      }
    } finally {
      setSubmitting(false);
      cancelHold();
    }
  }, [user, selectedProject, showToast, cancelHold, reachAHuman]);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>): void => {
    // Ticket "Race de doble fireSOS en hold repetido": the guard flips the
    // moment the hold is scheduled, not when fireSOS starts three seconds
    // later. A second press inside that window is ignored.
    if (!shouldScheduleHold({ holdScheduled: holdScheduledRef.current, submitting })) return;
    holdScheduledRef.current = true;
    setPressing(true);
    downAtRef.current = Date.now();
    // Ticket "onPointerLeave === onPointerUp": capture the pointer so a slide
    // off the button (small screen, shaky hand, work glove) still delivers the
    // pointerup here and the hold completes.
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture is best-effort; the hold still works without it.
    }
    const tick = (): void => {
      const elapsed = Date.now() - downAtRef.current;
      const p = Math.min(1, elapsed / HOLD_MS);
      setProgress(p);
      if (p < 1 && downAtRef.current > 0 && typeof window !== 'undefined') {
        rafRef.current = window.requestAnimationFrame(tick);
      }
    };
    if (typeof window !== 'undefined') {
      rafRef.current = window.requestAnimationFrame(tick);
    }
    confirmTimerRef.current = setTimeout(() => {
      void fireSOS();
    }, HOLD_MS);
  }, [submitting, fireSOS]);

  const onPointerUp = useCallback((event?: React.PointerEvent<HTMLButtonElement>): void => {
    if (submitting) return;
    // Ticket "onPointerLeave === onPointerUp cancela hold por deslizamiento
    // accidental": a leave while the pointer is STILL pressed is a slide, not
    // a release. `buttons > 0` means the finger is still down, so the hold
    // must survive it (the worker believes help was requested).
    if (event && typeof event.buttons === 'number' && event.buttons > 0) return;
    const downAt = downAtRef.current;
    if (downAt > 0 && !isLongPress(downAt, Date.now())) {
      cancelHold();
    }
    // If the long-press already fired, fireSOS handles cleanup itself.
  }, [submitting, cancelHold]);

  useEffect(() => {
    unmountedRef.current = false;
    // Ticket "Toast timer no cancelable en desmontaje": cancel the toast timer
    // and the hold timers when the component unmounts, so no state update lands
    // on an unmounted component.
    return () => {
      unmountedRef.current = true;
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      cancelHold();
    };
  }, [cancelHold]);

  if (mode !== 'emergency') return null;

  const ringPct = Math.round(progress * 100);

  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[10000] pointer-events-none">
      {toast && (
        <div
          role="status"
          data-testid="sos-toast"
          className="mb-3 mx-auto bg-zinc-900 text-white text-sm font-bold px-4 py-2 rounded-lg shadow-xl border border-white/20 pointer-events-auto"
        >
          {toast}
        </div>
      )}
      <button
        type="button"
        data-testid="sos-button"
        aria-label="Botón SOS — mantener presionado 3 segundos"
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        onPointerCancel={cancelHold}
        disabled={submitting}
        className="pointer-events-auto relative w-24 h-24 rounded-full bg-red-600 hover:bg-red-500 active:bg-red-700 text-white font-black text-xl tracking-widest ring-4 ring-white/30 shadow-[0_0_30px_rgba(220,38,38,0.6)] flex items-center justify-center select-none touch-none disabled:opacity-60"
        style={{
          background: pressing
            ? `conic-gradient(#fff ${ringPct}%, #dc2626 ${ringPct}% 100%)`
            : undefined,
        }}
      >
        <span className="absolute inset-2 rounded-full bg-red-600 flex items-center justify-center">
          {submitting ? '...' : 'SOS'}
        </span>
      </button>
    </div>
  );
}

export default SOSButton;
