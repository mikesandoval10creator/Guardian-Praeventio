// SPDX-License-Identifier: MIT
// OLA 3 · A9 Fase 2 — Unit tests for thin-event webhook dispatcher.

import { describe, it, expect, vi } from 'vitest';

import {
  validateWebhookUrl,
  buildThinWebhookEvent,
  signThinWebhookPayload,
  verifyThinWebhookSignature,
  deliverThinWebhook,
  type ThinWebhookEvent,
  type WebhookDeadLetterRecord,
} from './thinWebhookDispatcher.js';

const TEST_SIGNING_KEY = 'unit-test-hmac-signing-key-2027';

const SAMPLE_EVENT: ThinWebhookEvent = {
  eventId: 'evt-9001',
  type: 'bundle.ready',
  projectId: 'proj-faena-01',
  resourceId: 'bnd-44',
  status: 'completed',
  occurredAt: '2027-01-01T18:00:00.000Z',
};

describe('A9 Fase 2 — validateWebhookUrl (anti-SSRF + ADR-0022)', () => {
  it('accepts valid public HTTPS endpoints', () => {
    const res = validateWebhookUrl('https://hooks.partner-erp.example/v1/praeventio');
    expect(res.ok).toBe(true);
    expect(res.normalizedUrl).toBe('https://hooks.partner-erp.example/v1/praeventio');
  });

  it('rejects non-HTTPS, loopback, RFC1918 private IPs, IPv6 ULA/link-local, and Cloud Run metadata', () => {
    const blocked = [
      'http://hooks.partner-erp.example/v1',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.12/hook',
      'https://172.16.4.5/hook',
      'https://192.168.1.50/hook',
      'https://169.254.169.254/computeMetadata/v1/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://[::1]/hook',
      'https://[fe80::1]/hook',
      'https://[fd12:3456::1]/hook',
      'https://user:pass@hooks.partner-erp.example/hook',
    ];

    for (const url of blocked) {
      const res = validateWebhookUrl(url);
      expect(res.ok, `expected ${url} to be blocked`).toBe(false);
    }
  });

  it('blocks Chilean state and statutory agency domains per ADR-0022', () => {
    const stateUrls = [
      'https://api.suseso.cl/webhooks',
      'https://portal.dt.gob.cl/notify',
      'https://tramites.sernageomin.cl/events',
      'https://api.minsal.cl/intake',
      'https://servicios.gob.cl/hook',
      'https://api.isl.gob.cl/hook',
    ];

    for (const url of stateUrls) {
      const res = validateWebhookUrl(url);
      expect(res.ok, `expected ADR-0022 block on ${url}`).toBe(false);
      expect(res.reason).toMatch(/ADR-0022/i);
    }
  });
});

describe('A9 Fase 2 — zero-PII thin-event projection & RFC 8785 HMAC', () => {
  it('strips all PII/PHI fields and retains only the 6 thin-event keys', () => {
    const projected = buildThinWebhookEvent({
      eventId: 'evt-77',
      type: 'invoice.paid',
      projectId: 'proj-1',
      resourceId: 'inv-10',
      status: 'paid',
      occurredAt: '2027-01-01T18:00:00.000Z',
      rut: '11.222.333-4',
      email: 'ops@example.com',
      workerName: 'Juan Perez',
      medicalRecord: { notes: 'private' },
    });

    expect(Object.keys(projected).sort()).toEqual([
      'eventId',
      'occurredAt',
      'projectId',
      'resourceId',
      'status',
      'type',
    ]);
    expect(JSON.stringify(projected)).not.toContain('11.222.333-4');
    expect(JSON.stringify(projected)).not.toContain('ops@example.com');
  });

  it('produces identical HMAC signatures regardless of property insertion order and enforces replay window', () => {
    const ts = 1_800_000_000;
    const reordered: ThinWebhookEvent = {
      occurredAt: SAMPLE_EVENT.occurredAt,
      status: SAMPLE_EVENT.status,
      resourceId: SAMPLE_EVENT.resourceId,
      projectId: SAMPLE_EVENT.projectId,
      type: SAMPLE_EVENT.type,
      eventId: SAMPLE_EVENT.eventId,
    };

    const sigA = signThinWebhookPayload(SAMPLE_EVENT, TEST_SIGNING_KEY, ts);
    const sigB = signThinWebhookPayload(reordered, TEST_SIGNING_KEY, ts);

    expect(sigA.canonicalPayload).toBe(sigB.canonicalPayload);
    expect(sigA.signatureHeader).toBe(sigB.signatureHeader);
    expect(
      verifyThinWebhookSignature(reordered, TEST_SIGNING_KEY, sigA.signatureHeader, ts, ts + 30),
    ).toBe(true);
    // Expired timestamp (> 300s tolerance) MUST fail.
    expect(
      verifyThinWebhookSignature(reordered, TEST_SIGNING_KEY, sigA.signatureHeader, ts, ts + 301),
    ).toBe(false);
    // Tampered secret MUST fail.
    expect(
      verifyThinWebhookSignature(reordered, 'wrong-signing-key-2027-0000', sigA.signatureHeader, ts, ts + 10),
    ).toBe(false);
  });
});

describe('A9 Fase 2 — deliverThinWebhook & dead-letter routing', () => {
  it('never invokes fetch when URL is blocked by SSRF or ADR-0022', async () => {
    const fetchMock = vi.fn();
    const res = await deliverThinWebhook({
      subscriptionId: 'sub-1',
      targetUrl: 'https://api.suseso.cl/hook',
      secret: TEST_SIGNING_KEY,
      event: SAMPLE_EVENT,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.delivered).toBe(false);
    expect(res.blockedReason).toMatch(/ADR-0022/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delivers signed canonical JSON on 200 OK without dead-lettering', async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response('ok', { status: 200 }),
    );
    const dlqMock = vi.fn();

    const res = await deliverThinWebhook({
      subscriptionId: 'sub-2',
      targetUrl: 'https://hooks.partner-erp.example/events',
      secret: TEST_SIGNING_KEY,
      event: SAMPLE_EVENT,
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowSec: () => 1_800_000_000,
      onDeadLetter: dlqMock,
    });

    expect(res.delivered).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.deadLettered).toBe(false);
    expect(dlqMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers['X-Praeventio-Signature']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(headers['X-Praeventio-Event-Id']).toBe('evt-9001');
  });

  it('routes non-2xx responses into onDeadLetter with error metadata', async () => {
    const fetchMock = vi.fn(async () => new Response('err', { status: 503 }));
    const dlqRecords: WebhookDeadLetterRecord[] = [];

    const res = await deliverThinWebhook({
      subscriptionId: 'sub-3',
      targetUrl: 'https://hooks.partner-erp.example/events',
      secret: TEST_SIGNING_KEY,
      event: SAMPLE_EVENT,
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowSec: () => 1_800_000_000,
      onDeadLetter: (rec) => {
        dlqRecords.push(rec);
      },
    });

    expect(res.delivered).toBe(false);
    expect(res.statusCode).toBe(503);
    expect(res.deadLettered).toBe(true);
    expect(dlqRecords).toHaveLength(1);
    expect(dlqRecords[0]).toMatchObject({
      subscriptionId: 'sub-3',
      projectId: 'proj-faena-01',
      eventId: 'evt-9001',
      statusCode: 503,
    });
  });
});
