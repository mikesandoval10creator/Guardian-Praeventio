// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockNative = vi.hoisted(() => ({ value: true }));
const callbacks = vi.hoisted(() => new Map<string, (value: unknown) => void>());
const remove = vi.hoisted(() => vi.fn());
const getLaunchUrl = vi.hoisted(() => vi.fn<() => Promise<{ url: string } | undefined>>());
const getDeliveredNotifications = vi.hoisted(() =>
  vi.fn<() => Promise<{ notifications: Array<{ id?: string; data?: unknown }> }>>(),
);

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mockNative.value,
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    getLaunchUrl: () => getLaunchUrl(),
    addListener: vi.fn(async (event: string, callback: (value: unknown) => void) => {
      callbacks.set(event, callback);
      return { remove };
    }),
  },
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn(async (event: string, callback: (value: unknown) => void) => {
      callbacks.set(event, callback);
      return { remove };
    }),
    getDeliveredNotifications: () => getDeliveredNotifications(),
  },
}));

import { DEEP_LINK_EVENT_NAME } from '../../components/shared/DeepLinkHandler';
import {
  __resetDeepLinkBridgeForTests,
  registerDeepLinkListener,
} from './deepLinkBridge';
import {
  __resetNativePushActionBridgeForTests,
  checkColdStartLaunchUrl,
  dispatchNativeAppUrl,
  drainDeliveredPushNotifications,
  installNativePushActionBridge,
} from './nativePushActionBridge';

describe('native push action bridge', () => {
  beforeEach(() => {
    mockNative.value = true;
    callbacks.clear();
    remove.mockClear();
    getLaunchUrl.mockReset().mockResolvedValue(undefined);
    getDeliveredNotifications.mockReset().mockResolvedValue({ notifications: [] });
  });

  afterEach(async () => {
    await __resetNativePushActionBridgeForTests();
    __resetDeepLinkBridgeForTests();
  });

  it('installs before React mounts and dispatches a cold-start push action', async () => {
    const listener = vi.fn();
    window.addEventListener(DEEP_LINK_EVENT_NAME, listener as EventListener);

    await installNativePushActionBridge();
    const callback = callbacks.get('pushNotificationActionPerformed');
    expect(callback).toBeDefined();

    callback?.({
      notification: {
        data: { type: 'sos', projectId: 'p1', alertId: 'a1' },
      },
    });

    expect(listener).toHaveBeenCalledOnce();
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      url: '/emergencia-avanzada?alertId=a1&projectId=p1&source=push',
      projectId: 'p1',
    });
    window.removeEventListener(DEEP_LINK_EVENT_NAME, listener as EventListener);
  });

  it('does not register a native listener on web', async () => {
    mockNative.value = false;

    await installNativePushActionBridge();

    expect(callbacks.size).toBe(0);
  });

  it('cold-start getLaunchUrl buffers and replays to a listener that subscribes later', async () => {
    getLaunchUrl.mockResolvedValue({ url: 'https://app.praeventio.net/sos?lat=-33.4' });

    await checkColdStartLaunchUrl();

    const listener = vi.fn();
    const unsubscribe = registerDeepLinkListener(listener);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({ url: '/sos?lat=-33.4' });
    unsubscribe();
  });

  it('cold-start getLaunchUrl returning undefined does not dispatch', async () => {
    getLaunchUrl.mockResolvedValue(undefined);

    await checkColdStartLaunchUrl();

    const listener = vi.fn();
    const unsubscribe = registerDeepLinkListener(listener);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('getDeliveredNotifications dispatches actionable SOS data and ignores empty or unrelated payloads', async () => {
    getDeliveredNotifications.mockResolvedValue({
      notifications: [
        { id: 'n-empty', data: {} },
        { id: 'n-noise', data: { foo: 'bar', badge: '1' } },
        { id: 'n-sos', data: { projectId: 'p1', type: 'sos', alertId: 'a1' } },
      ],
    });

    await drainDeliveredPushNotifications();

    const listener = vi.fn();
    const unsubscribe = registerDeepLinkListener(listener);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({
      url: '/emergencia-avanzada?alertId=a1&projectId=p1&source=push',
      projectId: 'p1',
    });
    unsubscribe();
  });

  it('consumes the same URL only once across getLaunchUrl and appUrlOpen', async () => {
    const launchUrl = 'https://app.praeventio.net/sos?lat=-33.4';
    getLaunchUrl.mockResolvedValue({ url: launchUrl });

    const listener = vi.fn();
    const unsubscribe = registerDeepLinkListener(listener);

    await checkColdStartLaunchUrl();
    // Simulate OS also delivering the exact same launch URL via appUrlOpen.
    const secondDispatched = dispatchNativeAppUrl(launchUrl);

    expect(secondDispatched).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({ url: '/sos?lat=-33.4' });
    unsubscribe();
  });

  it('swallows native plugin rejections without breaking app boot', async () => {
    getLaunchUrl.mockRejectedValue(new Error('plugin_unavailable'));
    getDeliveredNotifications.mockRejectedValue(new Error('permission_denied'));

    await expect(checkColdStartLaunchUrl()).resolves.toBeUndefined();
    await expect(drainDeliveredPushNotifications()).resolves.toBeUndefined();
  });
});
