// SPDX-License-Identifier: MIT
// OLA 3 · A9 Fase 1 — Unit & integration tests for authenticated SSE stream.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import type { AddressInfo } from 'node:net';

import {
  createEventsStreamRouter,
  closeAllEventsStreams,
  getActiveEventsStreamCount,
  toThinSystemEvent,
  formatSseEvent,
  type SubscribeProjectEventsFn,
  type ThinSystemEvent,
} from './eventsStream.js';
import {
  ProjectMembershipError,
  type MinimalProjectsDb,
} from '../../services/auth/projectMembership.js';

function fakeAuth(uid = 'user-123') {
  return (req: Request, _res: Response, next: NextFunction) => {
    req.user = { uid };
    next();
  };
}

const passthroughLimiter = (_req: Request, _res: Response, next: NextFunction) => next();

const noopDb: MinimalProjectsDb = {
  collection: () => ({
    doc: () => ({
      get: async () => ({ exists: true, data: () => ({ members: ['user-123'] }) }),
    }),
  }),
};

describe('eventsStream — thin-event sanitizer & SSE formatter', () => {
  it('strips arbitrary PII/PHI fields and retains only the thin-event allowlist', () => {
    const thin = toThinSystemEvent(
      'doc-99',
      {
        id: 'evt-99',
        type: 'incident.created',
        projectId: 'proj-alpha',
        resourceId: 'inc-42',
        status: 'open',
        occurredAt: '2027-01-01T12:00:00.000Z',
        // Sensitive fields that MUST be dropped:
        rut: '12.345.678-9',
        email: 'worker@example.com',
        medicalNotes: 'confidential',
        payload: { nestedSecret: 'should-not-leak' },
      },
      'proj-fallback',
    );

    expect(thin).toEqual({
      eventId: 'evt-99',
      type: 'incident.created',
      projectId: 'proj-alpha',
      resourceId: 'inc-42',
      status: 'open',
      occurredAt: '2027-01-01T12:00:00.000Z',
    });
    expect(Object.keys(thin).sort()).toEqual([
      'eventId',
      'occurredAt',
      'projectId',
      'resourceId',
      'status',
      'type',
    ]);
  });

  it('sanitizes CR/LF from SSE id and event headers to prevent frame injection', () => {
    const frame = formatSseEvent({
      eventId: 'evt-1\nid: injected',
      type: 'alert.raised\r\nevent: evil',
      projectId: 'proj-1',
      resourceId: null,
      status: 'high',
      occurredAt: '2027-01-01T12:00:00.000Z',
    });

    expect(frame.startsWith('id: evt-1id: injected\nevent: alert.raisedevent: evil\ndata: ')).toBe(
      true,
    );
    expect(frame.endsWith('\n\n')).toBe(true);
  });
});

describe('GET /api/events/stream — security & validation gates', () => {
  beforeEach(() => {
    closeAllEventsStreams();
  });

  afterEach(() => {
    closeAllEventsStreams();
  });

  it('rejects JWT/auth tokens passed via querystring with HTTP 400 (no URL token leak)', async () => {
    const app = express();
    app.use(
      '/api/events',
      createEventsStreamRouter({
        authMiddleware: fakeAuth(),
        rateLimitMiddleware: passthroughLimiter,
        getDb: () => noopDb,
        assertMember: vi.fn(async () => undefined),
        subscribeProjectEvents: vi.fn(() => () => undefined),
      }),
    );

    for (const key of ['token', 'jwt', 'access_token', 'id_token', 'auth']) {
      const res = await request(app).get(`/api/events/stream?projectId=proj-1&${key}=sample`);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/forbidden in query parameters/i);
    }
  });

  it('rejects missing or malformed projectId with HTTP 400', async () => {
    const app = express();
    app.use(
      '/api/events',
      createEventsStreamRouter({
        authMiddleware: fakeAuth(),
        rateLimitMiddleware: passthroughLimiter,
        getDb: () => noopDb,
        assertMember: vi.fn(async () => undefined),
        subscribeProjectEvents: vi.fn(() => () => undefined),
      }),
    );

    const missing = await request(app).get('/api/events/stream');
    expect(missing.status).toBe(400);

    const bad = await request(app).get('/api/events/stream?projectId=../escape');
    expect(bad.status).toBe(400);
  });

  it('returns HTTP 403 when caller is not a project member (tenant isolation)', async () => {
    const app = express();
    app.use(
      '/api/events',
      createEventsStreamRouter({
        authMiddleware: fakeAuth('outsider-uid'),
        rateLimitMiddleware: passthroughLimiter,
        getDb: () => noopDb,
        assertMember: vi.fn(async () => {
          throw new ProjectMembershipError('not a member');
        }),
        subscribeProjectEvents: vi.fn(() => () => undefined),
      }),
    );

    const res = await request(app).get('/api/events/stream?projectId=proj-secret');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden' });
  });

  it('rejects malformed Last-Event-ID header with HTTP 400', async () => {
    const app = express();
    app.use(
      '/api/events',
      createEventsStreamRouter({
        authMiddleware: fakeAuth(),
        rateLimitMiddleware: passthroughLimiter,
        getDb: () => noopDb,
        assertMember: vi.fn(async () => undefined),
        subscribeProjectEvents: vi.fn(() => () => undefined),
      }),
    );

    const res = await request(app)
      .get('/api/events/stream?projectId=proj-1')
      .set('Last-Event-ID', 'bad id with spaces;drop');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/events/stream — streaming, Last-Event-ID, heartbeat & SIGTERM close', () => {
  afterEach(() => {
    closeAllEventsStreams();
  });

  it('streams thin events, forwards Last-Event-ID, emits heartbeats, and unsubscribes on closeAllEventsStreams()', async () => {
    const unsubscribeMock = vi.fn();
    let capturedLastEventId: string | null = null;
    let capturedAllowedTypes: ReadonlySet<string> | null = null;

    const subscribeProjectEvents: SubscribeProjectEventsFn = ({
      lastEventId,
      allowedTypes,
      onEvent,
    }) => {
      capturedLastEventId = lastEventId;
      capturedAllowedTypes = allowedTypes;

      const sampleEvent: ThinSystemEvent = {
        eventId: 'evt-202',
        type: 'finding.updated',
        projectId: 'proj-stream',
        resourceId: 'fnd-7',
        status: 'mitigated',
        occurredAt: '2027-01-01T15:00:00.000Z',
      };

      queueMicrotask(() => onEvent(sampleEvent));
      return unsubscribeMock;
    };

    const app = express();
    app.use(
      '/api/events',
      createEventsStreamRouter({
        authMiddleware: fakeAuth('member-1'),
        rateLimitMiddleware: passthroughLimiter,
        getDb: () => noopDb,
        assertMember: vi.fn(async () => undefined),
        subscribeProjectEvents,
        heartbeatIntervalMs: 15,
        retryMs: 3000,
      }),
    );

    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${port}/api/events/stream?projectId=proj-stream&types=finding.updated,incident.created`,
        {
          headers: {
            'Last-Event-ID': 'evt-201',
          },
        },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('x-accel-buffering')).toBe('no');

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let body = '';
      let closedTriggered = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        body += decoder.decode(value, { stream: true });
        if (!closedTriggered && body.includes('id: evt-202') && body.includes(': heartbeat')) {
          closedTriggered = true;
          expect(getActiveEventsStreamCount()).toBe(1);
          expect(closeAllEventsStreams()).toBe(1);
        }
      }

      expect(body).toContain('retry: 3000');
      expect(body).toContain(': connected');
      expect(body).toContain('id: evt-202');
      expect(body).toContain('event: finding.updated');
      expect(body).toContain('"resourceId":"fnd-7"');
      expect(body).toContain(': heartbeat');

      expect(capturedLastEventId).toBe('evt-201');
      expect(capturedAllowedTypes?.has('finding.updated')).toBe(true);
      expect(unsubscribeMock).toHaveBeenCalledTimes(1);
      expect(getActiveEventsStreamCount()).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
