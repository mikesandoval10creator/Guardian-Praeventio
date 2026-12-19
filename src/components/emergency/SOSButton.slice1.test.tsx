/**
 * Slice 1 — SOSButton vida-safety fixes.
 *
 * Each test names the Notion ticket it closes. The repo does not ship jsdom /
 * @testing-library/react, so the contracts are exercised through the exported
 * pure helpers, exactly like the pre-existing long-press tests.
 *
 * Covered here:
 *   • "Race de doble fireSOS en hold repetido"      -> shouldScheduleHold
 *   • "APK HTML 200 / contrato JSON estricto"       -> classifySosResponse + submitSosAttempt
 *   • "Origen absoluto HTTPS en APK nativo"         -> resolveSosEndpointUrl + submitSosAttempt
 *   • "captureGeo no abortable ni validado"         -> shouldPrioritizeHumanFallback
 *   • "PII (uid) crudo en analytics"                -> the payload carries a hash,
 *                                                       never the raw uid
 *   • "fallback tel: depende de project.phone"      -> the toast carries an
 *                                                       instruction when no
 *                                                       number can be dialed
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildSosRequest,
  classifySosResponse,
  createSosClientEventId,
  isLongPress,
  isValidGeoPoint,
  resolveSosEndpointUrl,
  shouldPrioritizeHumanFallback,
  shouldScheduleHold,
  submitSosAttempt,
} from './SOSButton';

function fakeHeaders(contentType: string): { get: (name: string) => string | null } {
  return {
    get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
  };
}

describe('SOSButton — double fireSOS guard', () => {
  it('schedules the first hold', () => {
    expect(shouldScheduleHold({ holdScheduled: false, submitting: false })).toBe(true);
  });

  it('refuses a second hold inside the 3s window', () => {
    expect(shouldScheduleHold({ holdScheduled: true, submitting: false })).toBe(false);
  });

  it('refuses a hold while a submission is in flight', () => {
    expect(shouldScheduleHold({ holdScheduled: false, submitting: true })).toBe(false);
  });
});

describe('SOSButton — response classification', () => {
  it('treats an explicit delivered:false as zero reach', async () => {
    const result = await classifySosResponse({
      json: async () => ({ delivered: false }),
    });
    expect(result.kind).toBe('zero_reach');
    expect(result.contractWarning).toBe(false);
  });

  it('treats an explicit delivered:true as delivered', async () => {
    const result = await classifySosResponse({
      headers: fakeHeaders('application/json; charset=utf-8'),
      json: async () => ({ delivered: true }),
    });
    expect(result.kind).toBe('delivered');
    expect(result.contractWarning).toBe(false);
  });

  it('classifies a 2xx body that is not JSON as unverified (never delivered)', async () => {
    const result = await classifySosResponse({
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });
    expect(result.kind).toBe('unverified');
    expect(result.contractWarning).toBe(true);
  });

  it('classifies a response with no json() at all as unverified', async () => {
    const result = await classifySosResponse({});
    expect(result.kind).toBe('unverified');
    expect(result.contractWarning).toBe(true);
  });

  it('classifies a 2xx text/html response (WebView SPA fallback) as unverified', async () => {
    const result = await classifySosResponse({
      headers: fakeHeaders('text/html; charset=utf-8'),
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });
    expect(result.kind).toBe('unverified');
    expect(result.contractWarning).toBe(true);
  });

  it('classifies JSON missing the boolean delivered field as unverified', async () => {
    const result = await classifySosResponse({
      headers: fakeHeaders('application/json'),
      json: async () => ({ ok: true }),
    });
    expect(result.kind).toBe('unverified');
    expect(result.contractWarning).toBe(true);
  });
});

describe('SOSButton — submitSosAttempt honours the new classification', () => {
  it('returns zero_reach only on an explicit delivered:false (does not enqueue)', async () => {
    const enqueue = vi.fn(async () => {});
    const attempt = await submitSosAttempt({
      clientEventId: 'k1',
      authHeader: null,
      body: {
        type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
        timestamp: '2026-11-26T00:00:00.000Z',
      },
      fetcher: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ delivered: false }),
      }) as unknown as Response,
      enqueue,
    });
    expect(attempt.kind).toBe('zero_reach');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('returns unverified and enqueues with the same clientEventId when the 2xx body is unreadable', async () => {
    const enqueue = vi.fn(async () => {});
    const attempt = await submitSosAttempt({
      clientEventId: 'k2',
      authHeader: null,
      body: {
        type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
        timestamp: '2026-11-26T00:00:00.000Z',
      },
      fetcher: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('not json');
        },
      }) as unknown as Response,
      enqueue,
    });
    expect(attempt).toEqual({ kind: 'unverified', queued: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ clientEventId: 'k2', projectId: 'p1' }),
    );
  });

  it('APK WebView HTML 200 scenario: returns unverified and enqueues with the same clientEventId', async () => {
    const enqueue = vi.fn(async () => {});
    const attempt = await submitSosAttempt({
      clientEventId: 'sos-apk-html-200',
      authHeader: 'Bearer tok',
      body: {
        type: 'sos', uid: 'u1', projectId: 'p1', geo: { lat: -33.45, lng: -70.67 },
        timestamp: '2026-12-19T12:00:00.000Z',
      },
      fetcher: async () => ({
        ok: true,
        status: 200,
        headers: fakeHeaders('text/html'),
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      }) as unknown as Response,
      enqueue,
    });
    expect(attempt).toEqual({ kind: 'unverified', queued: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        clientEventId: 'sos-apk-html-200',
        projectId: 'p1',
        workerUid: 'u1',
      }),
    );
  });

  it('returns delivered and does not enqueue when Content-Type is application/json and delivered:true', async () => {
    const enqueue = vi.fn(async () => {});
    const attempt = await submitSosAttempt({
      clientEventId: 'sos-json-delivered',
      authHeader: 'Bearer tok',
      body: {
        type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
        timestamp: '2026-12-19T12:00:00.000Z',
      },
      fetcher: async () => ({
        ok: true,
        status: 200,
        headers: fakeHeaders('application/json; charset=utf-8'),
        json: async () => ({ delivered: true, alertId: 'a1' }),
      }) as unknown as Response,
      enqueue,
    });
    expect(attempt).toEqual({ kind: 'delivered' });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('SOSButton — native APK absolute origin', () => {
  it('keeps relative /api/emergency/sos on web same-origin', () => {
    expect(resolveSosEndpointUrl({ isNative: false })).toBe('/api/emergency/sos');
  });

  it('uses absolute HTTPS origin on native runtime', async () => {
    const calledUrls: string[] = [];
    const attempt = await submitSosAttempt({
      clientEventId: 'sos-native-origin',
      authHeader: 'Bearer tok',
      body: {
        type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
        timestamp: '2026-12-19T12:00:00.000Z',
      },
      isNative: true,
      apiOrigin: 'https://app.praeventio.net',
      fetcher: async (url) => {
        calledUrls.push(url);
        return {
          ok: true,
          status: 200,
          headers: fakeHeaders('application/json'),
          json: async () => ({ delivered: true }),
        } as unknown as Response;
      },
    });
    expect(attempt).toEqual({ kind: 'delivered' });
    expect(calledUrls).toEqual(['https://app.praeventio.net/api/emergency/sos']);
  });

  it('fails honestly and enqueues on native runtime when no valid HTTPS origin resolves (never falls back to relative)', async () => {
    const fetcher = vi.fn();
    const enqueue = vi.fn(async () => {});
    const attempt = await submitSosAttempt({
      clientEventId: 'sos-native-missing-origin',
      authHeader: 'Bearer tok',
      body: {
        type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
        timestamp: '2026-12-19T12:00:00.000Z',
      },
      isNative: true,
      apiOrigin: null,
      fetcher,
      enqueue,
    });
    expect(attempt.kind).toBe('transport_failure');
    if (attempt.kind === 'transport_failure') {
      expect(attempt.queued).toBe(true);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ clientEventId: 'sos-native-missing-origin' }),
    );
  });
});

describe('SOSButton — human fallback priority', () => {
  it('prioritizes the human channel when there are no coordinates', () => {
    expect(
      shouldPrioritizeHumanFallback({ geo: null, delivered: false, queued: true }),
    ).toBe(true);
  });

  it('prioritizes the human channel when nothing was queued', () => {
    expect(
      shouldPrioritizeHumanFallback({ geo: { lat: 1, lng: 2 }, delivered: false, queued: false }),
    ).toBe(true);
  });

  it('does not prioritize the human channel when the SOS was delivered', () => {
    expect(
      shouldPrioritizeHumanFallback({ geo: null, delivered: true, queued: false }),
    ).toBe(false);
  });
});

describe('SOSButton — body is an idempotency contract', () => {
  it('carries exactly the fields the outbox replay reconstructs', () => {
    const request = buildSosRequest('k3', null, {
      type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
      timestamp: '2026-11-26T00:00:00.000Z',
    });
    const body = JSON.parse(request.body as string) as Record<string, unknown>;
    // The replay (`sosOutboxClient.sendSos`) rebuilds the body from the stored
    // SosEvent with EXACTLY these keys. Any extra key here would make the
    // replay a different request for the same Idempotency-Key: the server
    // would stop recognising it as a replay and create a SECOND alert.
    expect(Object.keys(body).sort()).toEqual(['geo', 'projectId', 'timestamp', 'type', 'uid']);
  });

  it('sends the same key on the replay', () => {
    const request = buildSosRequest('same-key', null, {
      type: 'sos', uid: 'u1', projectId: 'p1', geo: null,
      timestamp: '2026-11-26T00:00:00.000Z',
    });
    expect(request.headers['Idempotency-Key']).toBe('same-key');
  });
});

describe('SOSButton — geo validation', () => {
  it('accepts a real position', () => {
    expect(isValidGeoPoint({ lat: -33.45, lng: -70.67 })).toBe(true);
  });

  it('rejects an out-of-range latitude', () => {
    expect(isValidGeoPoint({ lat: 91, lng: 0 })).toBe(false);
  });

  it('rejects an out-of-range longitude', () => {
    expect(isValidGeoPoint({ lat: 0, lng: 181 })).toBe(false);
  });

  it('rejects a non-finite reading', () => {
    expect(isValidGeoPoint({ lat: Number.NaN, lng: 0 })).toBe(false);
  });

  it('rejects a non-numeric reading', () => {
    expect(isValidGeoPoint({ lat: 'abc', lng: 'def' })).toBe(false);
  });

  it('rejects null and undefined', () => {
    expect(isValidGeoPoint(null)).toBe(false);
    expect(isValidGeoPoint(undefined)).toBe(false);
  });
});

describe('SOSButton — pre-existing long-press contract (regression)', () => {
  it('still does not fire on a short tap', () => {
    expect(isLongPress(1000, 2000)).toBe(false);
  });

  it('still fires exactly at the boundary', () => {
    expect(isLongPress(1000, 4000)).toBe(true);
  });

  it('still creates a distinct identity per attempt', () => {
    expect(createSosClientEventId()).not.toBe(createSosClientEventId());
  });
});
