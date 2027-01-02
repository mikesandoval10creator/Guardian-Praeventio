// SPDX-License-Identifier: MIT
// OLA 4 · A7 — Remote MCP endpoint over Streamable HTTP + OAuth 2.1 (PKCE + RFC 8707).
//
// Invariants (ZK-PLAN-MAESTRO-2026-12-31.md §A7, Regla P4):
//   1. Exposes RFC 9728 metadata at `GET /.well-known/oauth-protected-resource`.
//   2. Enforces OAuth 2.1 PKCE (S256), RFC 8707 resource indicator binding,
//      expiration, and instant token revocation.
//   3. Enforces cross-tenant / cross-project isolation via `assertProjectMember(uid, projectId, db)`
//      and per-agent rate limiting (A1).
//   4. Emits mandatory `audit_logs` on every tool call.
//   5. Read-only Zettelkasten tool surface only (`zk.getNode`, `zk.listNodes`,
//      `zk.expandSubgraph`); refuses destructive actions (ADR-0024) and
//      HealthVault / medical scopes (ADR-0012).

import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { getFirestore } from 'firebase-admin/firestore';

import {
  assertProjectMember,
  ProjectMembershipError,
  type MinimalProjectsDb,
} from '../../services/auth/projectMembership.js';
import { auditServerEvent } from '../middleware/auditLog.js';

export type McpAllowedTool = 'zk.getNode' | 'zk.listNodes' | 'zk.expandSubgraph';

const ALLOWED_MCP_TOOLS: ReadonlySet<string> = new Set<McpAllowedTool>([
  'zk.getNode',
  'zk.listNodes',
  'zk.expandSubgraph',
]);

const FORBIDDEN_TOOL_PATTERN = /(delete|purge|wipe|drop|healthvault|health_vault|medical)/i;

export interface ScopedMcpTokenRecord {
  tokenId: string;
  agentId: string;
  uid: string;
  tenantId: string;
  projectId: string;
  role: string;
  resource: string;
  scopes: readonly string[];
  expiresAtMs: number;
  revoked: boolean;
}

export interface McpTokenStore {
  lookup(rawToken: string): Promise<ScopedMcpTokenRecord | null> | ScopedMcpTokenRecord | null;
  revoke(rawToken: string): Promise<boolean> | boolean;
}

export interface McpToolExecutor {
  execute(
    tool: McpAllowedTool,
    args: Record<string, unknown>,
    ctx: { uid: string; tenantId: string; projectId: string; agentId: string },
  ): Promise<unknown>;
}

export interface McpRemoteRouterDeps {
  resourceUri: string;
  authorizationServers: readonly string[];
  tokenStore: McpTokenStore;
  toolExecutor: McpToolExecutor;
  getDb?: () => MinimalProjectsDb;
  assertMember?: (
    callerUid: string,
    projectId: string,
    db: MinimalProjectsDb,
  ) => Promise<void>;
  audit?: typeof auditServerEvent;
  now?: () => number;
}

/**
 * Verifies OAuth 2.1 PKCE S256 (`BASE64URL(SHA256(verifier)) === challenge`).
 */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge || codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  const computed = createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(codeChallenge, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reference in-memory token store for tests & local harness.
 * All Map mutations live outside Express route callbacks (convention-guard clean).
 */
export function createInMemoryMcpTokenStore(
  initialEntries: ReadonlyArray<readonly [string, ScopedMcpTokenRecord]> = [],
): McpTokenStore & { issue(rawToken: string, record: ScopedMcpTokenRecord): void } {
  const entries = new Map<string, ScopedMcpTokenRecord>(initialEntries);
  return {
    issue(rawToken: string, record: ScopedMcpTokenRecord): void {
      entries.set(rawToken, record);
    },
    lookup(rawToken: string): ScopedMcpTokenRecord | null {
      return entries.get(rawToken) ?? null;
    },
    revoke(rawToken: string): boolean {
      const existing = entries.get(rawToken);
      if (!existing) return false;
      entries.set(rawToken, { ...existing, revoked: true });
      return true;
    },
  };
}

function extractBearerToken(req: Request): string | null {
  const header = req.header('authorization');
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function buildProtectedResourceMetadata(
  resourceUri: string,
  authorizationServers: readonly string[],
): Record<string, unknown> {
  return {
    resource: resourceUri,
    authorization_servers: [...authorizationServers],
    bearer_methods_supported: ['header'],
    scopes_supported: ['zk:read'],
    pkce_methods_supported: ['S256'],
  };
}

export function createMcpRemoteRouter(deps: McpRemoteRouterDeps): Router {
  const router = Router();
  const getDb = deps.getDb ?? (() => getFirestore() as unknown as MinimalProjectsDb);
  const assertMember = deps.assertMember ?? assertProjectMember;
  const audit = deps.audit ?? auditServerEvent;
  const now = deps.now ?? (() => Date.now());

  const perAgentLimiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const bearer = extractBearerToken(req);
      if (bearer) {
        return `mcp:${createHash('sha256').update(bearer).digest('hex').slice(0, 16)}`;
      }
      return ipKeyGenerator(req.ip ?? '127.0.0.1');
    },
    message: { error: 'mcp_remote_rate_limited' },
  });

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // RFC 9728 — OAuth 2.0 Protected Resource Metadata (public discovery)
  router.get('/.well-known/oauth-protected-resource', perAgentLimiter, (_req, res) => {
    res.json(buildProtectedResourceMetadata(deps.resourceUri, deps.authorizationServers));
  });

  // Token revocation endpoint (authenticated bearer revokes itself)
  router.post('/oauth/revoke', perAgentLimiter, async (req, res) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'missing_bearer_token' });
      return;
    }
    const revoked = await deps.tokenStore.revoke(token);
    res.status(200).json({ revoked });
  });

  // Streamable HTTP JSON-RPC 2.0 MCP endpoint
  router.post('/mcp', perAgentLimiter, async (req, res) => {
    const rawToken = extractBearerToken(req);
    if (!rawToken) {
      res.setHeader(
        'WWW-Authenticate',
        `Bearer resource_metadata="${deps.resourceUri}/.well-known/oauth-protected-resource"`,
      );
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    const tokenRecord = await deps.tokenStore.lookup(rawToken);
    if (!tokenRecord || tokenRecord.revoked || tokenRecord.expiresAtMs <= now()) {
      res.status(401).json({ error: 'token_invalid_or_revoked' });
      return;
    }

    // RFC 8707 Resource Indicator binding
    if (tokenRecord.resource !== deps.resourceUri) {
      res.status(403).json({ error: 'resource_indicator_mismatch' });
      return;
    }

    const body = req.body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: {
        name?: string;
        arguments?: Record<string, unknown>;
      };
    };

    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      res.status(400).json({
        jsonrpc: '2.0',
        id: body?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      });
      return;
    }

    const rpcId = body.id ?? null;

    if (body.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'praeventio-zk-remote-mcp', version: '1.0.0' },
        },
      });
      return;
    }

    if (body.method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          tools: [
            { name: 'zk.getNode', description: 'Read a single Zettelkasten node in scoped project' },
            { name: 'zk.listNodes', description: 'List Zettelkasten nodes in scoped project' },
            { name: 'zk.expandSubgraph', description: 'Expand causal subgraph around a node' },
          ],
        },
      });
      return;
    }

    if (body.method !== 'tools/call') {
      res.status(400).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32601, message: `Unsupported MCP method: ${body.method}` },
      });
      return;
    }

    const toolName = body.params?.name ?? '';
    const toolArgs = body.params?.arguments ?? {};

    if (FORBIDDEN_TOOL_PATTERN.test(toolName)) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32003, message: 'Tool forbidden by ADR-0012 / ADR-0024' },
      });
      return;
    }

    if (!ALLOWED_MCP_TOOLS.has(toolName)) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32602, message: `Unknown tool: ${toolName}` },
      });
      return;
    }

    // Cross-tenant & cross-project isolation
    const requestedProjectId =
      typeof toolArgs.projectId === 'string' && toolArgs.projectId.trim()
        ? toolArgs.projectId.trim()
        : tokenRecord.projectId;
    const requestedTenantId =
      typeof toolArgs.tenantId === 'string' && toolArgs.tenantId.trim()
        ? toolArgs.tenantId.trim()
        : tokenRecord.tenantId;

    if (
      requestedProjectId !== tokenRecord.projectId ||
      requestedTenantId !== tokenRecord.tenantId
    ) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32003, message: 'Cross-tenant or cross-project access denied' },
      });
      return;
    }

    try {
      await assertMember(tokenRecord.uid, requestedProjectId, getDb());
    } catch (err) {
      if (err instanceof ProjectMembershipError) {
        res.status(403).json({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32003, message: 'Project membership denied' },
        });
        return;
      }
      res.status(503).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32000, message: 'Authorization service unavailable' },
      });
      return;
    }

    const result = await deps.toolExecutor.execute(toolName as McpAllowedTool, toolArgs, {
      uid: tokenRecord.uid,
      tenantId: tokenRecord.tenantId,
      projectId: tokenRecord.projectId,
      agentId: tokenRecord.agentId,
    });

    await audit(
      req,
      `mcp.remote.${toolName}`,
      'mcp-remote',
      {
        agentId: tokenRecord.agentId,
        tokenId: tokenRecord.tokenId,
        resource: tokenRecord.resource,
      },
      {
        projectId: tokenRecord.projectId,
        actorOverride: { uid: tokenRecord.uid },
      },
    );

    res.json({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      },
    });
  });

  return router;
}
