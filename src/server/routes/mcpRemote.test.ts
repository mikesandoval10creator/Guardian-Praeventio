// SPDX-License-Identifier: MIT
// OLA 4 · A7 — Behavioral tests for remote MCP Streamable HTTP + OAuth 2.1 (PKCE + RFC 8707).

import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, it, expect, vi } from 'vitest';

import {
  ProjectMembershipError,
  type MinimalProjectsDb,
} from '../../services/auth/projectMembership.js';
import {
  createMcpRemoteRouter,
  createInMemoryMcpTokenStore,
  verifyPkceS256,
  type ScopedMcpTokenRecord,
} from './mcpRemote.js';

const RESOURCE_URI = 'https://api.praeventio.cl/api/mcp/remote';
const TEST_TOKEN = 'mcp-scoped-fixture-token-001';

const noopDb: MinimalProjectsDb = {
  collection: () => ({
    doc: () => ({
      get: async () => ({ exists: true, data: () => ({ members: ['user-1'] }) }),
    }),
  }),
};

function buildTokenRecord(overrides: Partial<ScopedMcpTokenRecord> = {}): ScopedMcpTokenRecord {
  return {
    tokenId: 'tok-1',
    agentId: 'agent-ops-1',
    uid: 'user-1',
    tenantId: 'tenant-alpha',
    projectId: 'proj-alpha',
    role: 'operator',
    resource: RESOURCE_URI,
    scopes: ['zk:read'],
    expiresAtMs: Date.now() + 300_000,
    revoked: false,
    ...overrides,
  };
}

describe('OLA 4 · A7 — Remote MCP (Streamable HTTP + OAuth 2.1)', () => {
  it('verifies OAuth 2.1 PKCE S256 challenges correctly', () => {
    const verifier = 'a'.repeat(48);
    const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256('b'.repeat(48), challenge)).toBe(false);
    expect(verifyPkceS256('too-short', challenge)).toBe(false);
  });

  it('serves RFC 9728 metadata at /.well-known/oauth-protected-resource', async () => {
    const store = createInMemoryMcpTokenStore();
    const app = express();
    app.use(express.json());
    app.use(
      createMcpRemoteRouter({
        resourceUri: RESOURCE_URI,
        authorizationServers: ['https://auth.praeventio.cl'],
        tokenStore: store,
        toolExecutor: { execute: vi.fn() },
        getDb: () => noopDb,
        assertMember: vi.fn(async () => undefined),
        audit: vi.fn(async () => true),
      }),
    );

    const res = await request(app).get('/.well-known/oauth-protected-resource');
    expect(res.status).toBe(200);
    expect(res.body.resource).toBe(RESOURCE_URI);
    expect(res.body.pkce_methods_supported).toEqual(['S256']);
  });

  it('rejects unauthenticated requests with 401 and RFC 9728 WWW-Authenticate header', async () => {
    const store = createInMemoryMcpTokenStore();
    const app = express();
    app.use(express.json());
    app.use(
      createMcpRemoteRouter({
        resourceUri: RESOURCE_URI,
        authorizationServers: ['https://auth.praeventio.cl'],
        tokenStore: store,
        toolExecutor: { execute: vi.fn() },
        getDb: () => noopDb,
        assertMember: vi.fn(async () => undefined),
        audit: vi.fn(async () => true),
      }),
    );

    const res = await request(app)
      .post('/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain(
      `resource_metadata="${RESOURCE_URI}/.well-known/oauth-protected-resource"`,
    );
  });

  it('enforces RFC 8707 resource binding, cross-tenant isolation, revocation, and audit_logs', async () => {
    const store = createInMemoryMcpTokenStore([[TEST_TOKEN, buildTokenRecord()]]);
    const executeMock = vi.fn(async () => ({ id: 'node-1', title: 'Control Crítico' }));
    const auditMock = vi.fn(async () => true);
    const assertMemberMock = vi.fn(async () => undefined);

    const app = express();
    app.use(express.json());
    app.use(
      createMcpRemoteRouter({
        resourceUri: RESOURCE_URI,
        authorizationServers: ['https://auth.praeventio.cl'],
        tokenStore: store,
        toolExecutor: { execute: executeMock },
        getDb: () => noopDb,
        assertMember: assertMemberMock,
        audit: auditMock,
      }),
    );

    // 1. Invalid JSON-RPC payload returns 400
    const badRpc = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${TEST_TOKEN}`)
      .send({ method: 'tools/list' });
    expect(badRpc.status).toBe(400);

    // 2. Valid tools/call executes & writes audit_logs
    const okRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${TEST_TOKEN}`)
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'zk.getNode', arguments: { projectId: 'proj-alpha', nodeId: 'node-1' } },
      });
    expect(okRes.status).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.anything(),
      'mcp.remote.zk.getNode',
      'mcp-remote',
      expect.objectContaining({
        agentId: 'agent-ops-1',
        tokenId: 'tok-1',
        resource: RESOURCE_URI,
      }),
      {
        projectId: 'proj-alpha',
        actorOverride: { uid: 'user-1' },
      },
    );

    // 3. Cross-project access is rejected with 403
    const crossRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${TEST_TOKEN}`)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'zk.getNode', arguments: { projectId: 'proj-other', nodeId: 'node-1' } },
      });
    expect(crossRes.status).toBe(403);

    // 4. Destructive / HealthVault tool calls are blocked (ADR-0012 / ADR-0024)
    const forbiddenRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${TEST_TOKEN}`)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'healthvault.delete', arguments: { projectId: 'proj-alpha' } },
      });
    expect(forbiddenRes.status).toBe(403);

    // 5. RFC 8707 resource indicator mismatch returns 403
    const wrongResourceTok = 'mcp-scoped-fixture-token-wrong-res';
    store.issue(
      wrongResourceTok,
      buildTokenRecord({
        tokenId: 'tok-wrong-res',
        resource: 'https://other-service.example.com/mcp',
      }),
    );
    const wrongRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${wrongResourceTok}`)
      .send({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(wrongRes.status).toBe(403);

    // 6. Token revocation immediately blocks subsequent calls with 401
    const revokeRes = await request(app)
      .post('/oauth/revoke')
      .set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body).toEqual({ revoked: true });

    const afterRevokeRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${TEST_TOKEN}`)
      .send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    expect(afterRevokeRes.status).toBe(401);

    // 7. Membership failure returns 403
    const tok2 = 'mcp-scoped-fixture-token-002';
    store.issue(tok2, buildTokenRecord({ tokenId: 'tok-2' }));
    assertMemberMock.mockRejectedValueOnce(new ProjectMembershipError('denied'));
    const deniedRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${tok2}`)
      .send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'zk.listNodes', arguments: { projectId: 'proj-alpha' } },
      });
    expect(deniedRes.status).toBe(403);
  });
});
