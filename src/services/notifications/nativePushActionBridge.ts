import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { logger } from '../../utils/logger';
import { dispatchDeepLink } from './deepLinkBridge';
import { dispatchNotificationDeepLink } from './notificationDeepLinkDispatch';

interface NativeListenerHandle {
  remove: () => Promise<void> | void;
}

const ACTIONABLE_PUSH_DATA_KEYS = [
  'projectId',
  'type',
  'alertId',
  'nodeId',
  'emergencyType',
] as const;

let installed = false;
let listenerHandle: NativeListenerHandle | null = null;
let installPromise: Promise<void> | null = null;
// In-memory consume-once set: on Android/iOS cold start, the same launch URL
// can arrive via both `App.getLaunchUrl()` and `appUrlOpen`. Tracking consumed
// slugs prevents dispatching the same navigation twice during bootstrap.
const consumedAppUrls = new Set<string>();

function extractStringRecord(candidate: unknown): Record<string, string> | undefined {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;

  const entries = Object.entries(candidate).filter(([, value]) => typeof value === 'string');
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function notificationData(action: unknown): Record<string, string> | undefined {
  const candidate = (action as { notification?: { data?: unknown } } | null)?.notification?.data;
  return extractStringRecord(candidate);
}

function hasActionableNotificationData(
  data: Record<string, string> | undefined,
): data is Record<string, string> {
  if (!data) return false;
  return ACTIONABLE_PUSH_DATA_KEYS.some(
    (key) => typeof data[key] === 'string' && data[key].trim().length > 0,
  );
}

/**
 * Parse an incoming Universal Link / App Link URL into an in-app slug and
 * dispatch it through `deepLinkBridge` at most once per process bootstrap.
 */
export function dispatchNativeAppUrl(rawUrl: string): boolean {
  try {
    // rawUrl example: 'https://app.praeventio.net/sos?lat=-33.4&lng=-70.6'.
    // Use URL parsing so we get pathname+search+hash even if the host changes
    // (staging domain, custom dev tunnel, etc.).
    const parsed = new URL(rawUrl);
    const slug = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    if (consumedAppUrls.has(slug)) return false;
    consumedAppUrls.add(slug);
    dispatchDeepLink({ url: slug });
    return true;
  } catch (err) {
    logger.warn('appUrlOpen: failed to parse incoming URL', {
      url: rawUrl,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Dispatch a delivered push notification's data payload ONLY when it carries
 * an actionable domain key (`projectId`, `type`, `alertId`, `nodeId`, or
 * `emergencyType`) so ambient/non-actionable notifications never hijack
 * navigation to `/notifications` on cold start.
 */
export function dispatchDeliveredNotificationData(rawData: unknown): boolean {
  const data = extractStringRecord(rawData);
  if (!hasActionableNotificationData(data)) return false;
  try {
    dispatchNotificationDeepLink(data);
    return true;
  } catch (error) {
    logger.warn('cold-start delivered notification dispatch failed', { error: String(error) });
    return false;
  }
}

/**
 * Cold-start App Link / Universal Link recovery: when the OS launches a killed
 * app via an App Link, `appUrlOpen` may not fire before bootstrap completes.
 * Query `App.getLaunchUrl()` once and hand off through `dispatchNativeAppUrl`
 * (deduplicated against `appUrlOpen` and buffered by `deepLinkBridge`).
 */
export function checkColdStartLaunchUrl(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve();
  return Promise.resolve()
    .then(() => CapacitorApp.getLaunchUrl())
    .then((result) => {
      if (result && typeof result.url === 'string' && result.url.length > 0) {
        dispatchNativeAppUrl(result.url);
      }
    })
    .catch((error) => {
      logger.warn('cold-start getLaunchUrl failed', { error: String(error) });
    });
}

/**
 * Cold-start delivered push recovery: inspects notifications already sitting
 * in the OS tray when the process was dead and dispatches only actionable
 * payloads through `dispatchNotificationDeepLink`.
 */
export function drainDeliveredPushNotifications(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve();
  return Promise.resolve()
    .then(() => PushNotifications.getDeliveredNotifications())
    .then((result) => {
      const list = Array.isArray(result?.notifications) ? result.notifications : [];
      for (const item of list) {
        dispatchDeliveredNotificationData((item as { data?: unknown } | null)?.data);
      }
    })
    .catch((error) => {
      logger.warn('cold-start getDeliveredNotifications failed', { error: String(error) });
    });
}

/**
 * Install before React mounts so a cold-start push action cannot be lost while
 * the lazy router tree is still loading. DeepLinkBridge buffers its dispatch
 * until DeepLinkHandler subscribes.
 */
export function installNativePushActionBridge(): Promise<void> {
  if (!Capacitor.isNativePlatform() || installed) return Promise.resolve();
  if (installPromise) return installPromise;

  installPromise = Promise.resolve()
    .then(() =>
      PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        try {
          dispatchNotificationDeepLink(notificationData(action));
        } catch (error) {
          logger.warn('cold-start push action dispatch failed', { error: String(error) });
        }
      }),
    )
    .then((handle) => {
      listenerHandle = handle;
      installed = true;
    })
    .catch((error) => {
      logger.warn('cold-start push action listener failed to register', { error: String(error) });
    })
    .finally(() => {
      installPromise = null;
    });

  return installPromise;
}

/** Test-only cleanup; the production bridge lives for the app process lifetime. */
export async function __resetNativePushActionBridgeForTests(): Promise<void> {
  const handle = listenerHandle;
  listenerHandle = null;
  installed = false;
  installPromise = null;
  consumedAppUrls.clear();
  if (handle) await handle.remove();
}
