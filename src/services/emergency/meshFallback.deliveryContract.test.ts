// Hy3-audit SOS delivery contract tests for `meshFallback.enqueueOutbound`:
//   - Unconfirmed send (deliveryConfidence: 'believed' or 'queued') -> confirmed: false.
//   - Confirmed send (deliveryConfidence: 'confirmed') -> confirmed: true.
//   - no-transport / queue-rejected / transport-error -> confirmed: false.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  enqueueOutbound,
  registerMeshTransport,
  __resetForTests,
} from './meshFallback';
import type { TransportFacade } from '../mesh/transportFacade';

vi.mock('../mesh/meshKeyStore', () => ({
  getMeshSigningKeyDetailed: vi.fn(async () => ({ status: 'missing' })),
}));

vi.mock('../../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
  __resetForTests();
});

afterEach(() => {
  __resetForTests();
});

const SAMPLE_SOS = {
  projectId: 'proj-1',
  emergencyType: 'fall',
  uid: 'worker-1',
  triggeredAtMs: 1_700_000_000_000,
};

describe('meshFallback.enqueueOutbound — SOS delivery confirmation contract', () => {
  it('returns confirmed:false when no transport is registered', async () => {
    const res = await enqueueOutbound(SAMPLE_SOS);
    expect(res).toEqual({
      enqueued: false,
      confirmed: false,
      reason: 'no-transport',
    });
  });

  it('returns confirmed:false when facade reports deliveryConfidence="believed" (no real ACK)', async () => {
    const fakeFacade = {
      sendLocal: vi.fn(async () => ({
        enqueued: true,
        deliveredTo: ['peer-1'],
        queued: [],
        confirmedTo: [],
        deliveryConfidence: 'believed' as const,
      })),
    } as unknown as TransportFacade;

    registerMeshTransport(fakeFacade);
    const res = await enqueueOutbound(SAMPLE_SOS);

    expect(res.enqueued).toBe(true);
    expect(res.confirmed).toBe(false);
    expect(res.deliveryConfidence).toBe('believed');
    expect(res.packetId).toBeTruthy();
  });

  it('returns confirmed:true ONLY when facade reports deliveryConfidence="confirmed"', async () => {
    const fakeFacade = {
      sendLocal: vi.fn(async () => ({
        enqueued: true,
        deliveredTo: ['sup-1'],
        queued: [],
        confirmedTo: ['sup-1'],
        deliveryConfidence: 'confirmed' as const,
      })),
    } as unknown as TransportFacade;

    registerMeshTransport(fakeFacade);
    const res = await enqueueOutbound(SAMPLE_SOS);

    expect(res.enqueued).toBe(true);
    expect(res.confirmed).toBe(true);
    expect(res.deliveryConfidence).toBe('confirmed');
  });

  it('returns confirmed:false on queue-rejected and transport-error', async () => {
    registerMeshTransport({
      sendLocal: vi.fn(async () => ({
        enqueued: false,
        deliveredTo: [],
        queued: [],
        confirmedTo: [],
        deliveryConfidence: 'unknown' as const,
      })),
    } as unknown as TransportFacade);
    const rejected = await enqueueOutbound(SAMPLE_SOS);
    expect(rejected.enqueued).toBe(false);
    expect(rejected.confirmed).toBe(false);
    expect(rejected.reason).toBe('queue-rejected');

    registerMeshTransport({
      sendLocal: vi.fn(async () => {
        throw new Error('ble_crash');
      }),
    } as unknown as TransportFacade);
    const errored = await enqueueOutbound(SAMPLE_SOS);
    expect(errored.enqueued).toBe(false);
    expect(errored.confirmed).toBe(false);
    expect(errored.reason).toBe('transport-error');
  });
});
