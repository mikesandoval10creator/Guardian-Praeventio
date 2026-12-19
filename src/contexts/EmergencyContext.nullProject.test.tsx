// @vitest-environment jsdom
// Regression test: EmergencyContext.triggerEmergency must NOT silently drop an
// SOS when projectId is undefined; it must mark failed delivery status and
// attempt meshEnqueueOutbound('unscoped_sos').

import React from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const meshEnqueueMock = vi.hoisted(() =>
  vi.fn(async () => ({ enqueued: true, packetId: 'mesh-unscoped-1' })),
);
const loggerErrorMock = vi.hoisted(() => vi.fn());

vi.mock('../services/emergency/emergencyDeliveryOutbox', () => ({
  submitEmergencyDelivery: vi.fn(),
  subscribeEmergencyDelivery: vi.fn(() => () => undefined),
}));
vi.mock('../services/firebase', () => ({
  db: {},
  auth: { currentUser: { uid: 'worker-1' } },
  serverTimestamp: () => 'server-timestamp',
}));
vi.mock('../utils/logger', () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../lib/sentry', () => ({ captureEmergencyError: vi.fn() }));
vi.mock('../services/emergency/meshFallback', () => ({
  enqueueOutbound: meshEnqueueMock,
}));
vi.mock('../utils/networkStatus', () => ({ isOnline: () => true }));

const { EmergencyProvider, useEmergency } = await import('./EmergencyContext');

const handle = { ctx: null as ReturnType<typeof useEmergency> | null };
function Harness() {
  handle.ctx = useEmergency();
  return null;
}

beforeEach(() => {
  meshEnqueueMock.mockClear();
  loggerErrorMock.mockClear();
  handle.ctx = null;
});

describe('EmergencyContext missing projectId fallback', () => {
  it('activates locally, sets explicit failed status, logs error, and enqueues unscoped mesh SOS', async () => {
    render(
      <EmergencyProvider>
        <Harness />
      </EmergencyProvider>,
    );

    await act(async () => {
      await handle.ctx!.triggerEmergency('fall', undefined);
    });

    expect(handle.ctx?.isEmergencyActive).toBe(true);
    expect(handle.ctx?.emergencyDeliveryStatus).toMatchObject({
      operation: 'activation',
      projectId: 'unscoped_sos',
      status: 'failed',
      queued: false,
    });
    expect(loggerErrorMock).toHaveBeenCalled();
    expect(meshEnqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'unscoped_sos',
        emergencyType: 'fall',
        uid: 'worker-1',
      }),
    );
  });
});
