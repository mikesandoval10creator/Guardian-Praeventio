// SPDX-License-Identifier: MIT
// OLA 3 · A9 Fase 2 — B2D thin-event outbound webhooks with anti-SSRF,
// ADR-0022 state-agency blocklist, RFC 8785 HMAC-SHA256 signing, and DLQ.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import { canonicalize } from '../../server/middleware/canonicalBody.js';

export interface ThinWebhookEvent {
  eventId: string;
  type: string;
  projectId: string;
  resourceId: string | null;
  status: string | null;
  occurredAt: string;
}

export interface WebhookUrlValidationResult {
  ok: boolean;
  reason?: string;
  normalizedUrl?: string;
}

export interface WebhookDeadLetterRecord {
  subscriptionId: string;
  projectId: string;
  eventId: string;
  eventType: string;
  targetUrl: string;
  statusCode: number | null;
  errorMessage: string;
  failedAt: string;
}

export interface DeliverThinWebhookParams {
  subscriptionId: string;
  targetUrl: string;
  secret: string;
  event: ThinWebhookEvent;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowSec?: () => number;
  onDeadLetter?: (record: WebhookDeadLetterRecord) => Promise<void> | void;
}

export interface DeliverThinWebhookResult {
  delivered: boolean;
  statusCode: number | null;
  blockedReason?: string;
  deadLettered: boolean;
  signatureHeader?: string;
  timestampHeader?: string;
}

// ADR-0022: outbound webhooks to Chilean state/regulatory agencies are strictly
// forbidden. Official reporting uses audited, human-approved workflows only.
const FORBIDDEN_STATE_DOMAINS = [
  'gob.cl',
  'gov.cl',
  'suseso.cl',
  'dt.gob.cl',
  'sernageomin.cl',
  'minsal.cl',
  'isl.gob.cl',
  'directemar.cl',
  'senapred.cl',
  'onemi.cl',
  'achs.cl',
  'mutual.cl',
  'ist.cl',
] as const;

const FORBIDDEN_INTERNAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'host.docker.internal',
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark range
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
  if (
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true; // link-local fe80::/10
  }
  if (normalized.startsWith('::ffff:')) {
    const mappedV4 = normalized.slice('::ffff:'.length);
    if (isIP(mappedV4) === 4) {
      return isPrivateOrReservedIpv4(mappedV4);
    }
    return true;
  }
  return false;
}

function matchesForbiddenDomain(hostname: string): boolean {
  return FORBIDDEN_STATE_DOMAINS.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
}

/**
 * Validates an outbound webhook target URL against SSRF and ADR-0022 rules.
 * Enforces HTTPS, blocks private/loopback/metadata IPs, embedded credentials,
 * internal hostnames, and state-agency domains.
 */
export function validateWebhookUrl(rawUrl: string): WebhookUrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, reason: 'Webhook URL is required' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'Invalid webhook URL syntax' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Webhook URL must use HTTPS' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Webhook URL must not contain embedded credentials' };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!rawHost) {
    return { ok: false, reason: 'Webhook URL missing hostname' };
  }

  if (
    FORBIDDEN_INTERNAL_HOSTNAMES.has(rawHost) ||
    rawHost.endsWith('.internal') ||
    rawHost.endsWith('.local') ||
    rawHost.endsWith('.localhost')
  ) {
    return { ok: false, reason: 'Internal or loopback hostnames are forbidden (SSRF guard)' };
  }

  const ipVersion = isIP(rawHost);
  if (ipVersion === 4 && isPrivateOrReservedIpv4(rawHost)) {
    return { ok: false, reason: 'Private, loopback, or metadata IPv4 addresses are forbidden (SSRF guard)' };
  }
  if (ipVersion === 6 && isPrivateOrReservedIpv6(rawHost)) {
    return { ok: false, reason: 'Private, loopback, or link-local IPv6 addresses are forbidden (SSRF guard)' };
  }

  if (matchesForbiddenDomain(rawHost)) {
    return {
      ok: false,
      reason: 'Outbound webhooks to state or statutory agency domains are forbidden (ADR-0022)',
    };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

function readSafeField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : null;
}

/**
 * Projects an arbitrary event record onto the strict zero-PII/PHI thin-event
 * contract. Drops RUT, emails, names, medical records, and nested payloads.
 */
export function buildThinWebhookEvent(raw: Record<string, unknown>): ThinWebhookEvent {
  const eventId = readSafeField(raw, 'eventId') ?? readSafeField(raw, 'id');
  const type = readSafeField(raw, 'type');
  const projectId = readSafeField(raw, 'projectId');
  const occurredAt = readSafeField(raw, 'occurredAt') ?? new Date().toISOString();

  if (!eventId || !type || !projectId) {
    throw new Error('ThinWebhookEvent requires non-empty eventId, type, and projectId');
  }

  return {
    eventId,
    type,
    projectId,
    resourceId: readSafeField(raw, 'resourceId'),
    status: readSafeField(raw, 'status'),
    occurredAt,
  };
}

/**
 * Computes an RFC 8785 canonical JSON + timestamp HMAC-SHA256 signature.
 * Format: `v1=<hex>` over `${timestampSec}.${canonicalize(event)}`.
 */
export function signThinWebhookPayload(
  event: ThinWebhookEvent,
  secret: string,
  timestampSec: number,
): { canonicalPayload: string; signatureHeader: string; timestampHeader: string } {
  if (!secret || secret.length < 16) {
    throw new Error('Webhook signing secret must be at least 16 characters');
  }
  const canonicalPayload = canonicalize(event);
  const timestampHeader = String(Math.floor(timestampSec));
  const signingInput = `${timestampHeader}.${canonicalPayload}`;
  const digest = createHmac('sha256', secret).update(signingInput, 'utf8').digest('hex');
  return {
    canonicalPayload,
    signatureHeader: `v1=${digest}`,
    timestampHeader,
  };
}

/**
 * Constant-time verification of a `X-Praeventio-Signature` header with
 * replay-window enforcement (default 300s).
 */
export function verifyThinWebhookSignature(
  event: ThinWebhookEvent,
  secret: string,
  signatureHeader: string,
  timestampSec: number,
  nowSec: number = Math.floor(Date.now() / 1000),
  toleranceSec = 300,
): boolean {
  if (!signatureHeader.startsWith('v1=')) return false;
  if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > toleranceSec) {
    return false;
  }
  const expected = signThinWebhookPayload(event, secret, timestampSec).signatureHeader;
  const actualBuf = Buffer.from(signatureHeader, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Delivers a signed zero-PII thin event to a validated B2D webhook target.
 * Routes non-2xx or network/timeout failures to `onDeadLetter`.
 */
export async function deliverThinWebhook(
  params: DeliverThinWebhookParams,
): Promise<DeliverThinWebhookResult> {
  const validation = validateWebhookUrl(params.targetUrl);
  if (!validation.ok || !validation.normalizedUrl) {
    return {
      delivered: false,
      statusCode: null,
      blockedReason: validation.reason ?? 'Blocked webhook URL',
      deadLettered: false,
    };
  }

  // Re-project through allowlist defensively so callers cannot sneak PII/PHI.
  const thinEvent = buildThinWebhookEvent(
    params.event as unknown as Record<string, unknown>,
  );
  const ts = params.nowSec ? params.nowSec() : Math.floor(Date.now() / 1000);
  const { canonicalPayload, signatureHeader, timestampHeader } =
    signThinWebhookPayload(thinEvent, params.secret, ts);

  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? 5_000;

  let statusCode: number | null = null;
  let errorMessage = '';

  try {
    const response = await fetchFn(validation.normalizedUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Praeventio-Signature': signatureHeader,
        'X-Praeventio-Timestamp': timestampHeader,
        'X-Praeventio-Event-Id': thinEvent.eventId,
        'X-Praeventio-Event-Type': thinEvent.type,
      },
      body: canonicalPayload,
      signal: AbortSignal.timeout(timeoutMs),
    });

    statusCode = response.status;
    if (response.ok) {
      return {
        delivered: true,
        statusCode,
        deadLettered: false,
        signatureHeader,
        timestampHeader,
      };
    }
    errorMessage = `Webhook receiver responded with HTTP ${response.status}`;
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  let deadLettered = false;
  if (params.onDeadLetter) {
    await params.onDeadLetter({
      subscriptionId: params.subscriptionId,
      projectId: thinEvent.projectId,
      eventId: thinEvent.eventId,
      eventType: thinEvent.type,
      targetUrl: validation.normalizedUrl,
      statusCode,
      errorMessage: errorMessage.slice(0, 256),
      failedAt: new Date(ts * 1000).toISOString(),
    });
    deadLettered = true;
  }

  return {
    delivered: false,
    statusCode,
    deadLettered,
    signatureHeader,
    timestampHeader,
  };
}
