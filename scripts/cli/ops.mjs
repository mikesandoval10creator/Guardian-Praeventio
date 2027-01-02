#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// OLA 3 · A3-b — HTTP operator CLI (`ops.mjs`) for agents & operators.
//
// Invariants (ZK-PLAN-MAESTRO-2026-12-31.md §A3-b, Regla P4):
//   1. Zero `firebase-admin` imports: every call goes over Express HTTP with
//      scoped `agent_key` authentication (A1) and RBAC enforcement.
//   2. Mandatory `Idempotency-Key` header on every mutating request (A8).
//   3. Strict JSON output on stdout for deterministic agent parsing.
//   4. Refuses delete/destructive commands (ADR-0024) and HealthVault access (ADR-0012).

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export class OpsCliError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode=1]
   */
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'OpsCliError';
    this.exitCode = exitCode;
  }
}

const FORBIDDEN_SUBCOMMANDS = new Set([
  'delete',
  'purge',
  'wipe',
  'healthvault',
  'health-vault',
  'medical',
]);

/**
 * @param {readonly string[]} args
 * @param {string} name
 * @returns {string | undefined}
 */
export function parseFlag(args, name) {
  const idx = args.indexOf(name);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

/**
 * @param {readonly string[]} args
 * @param {string} name
 * @returns {boolean}
 */
export function hasFlag(args, name) {
  return args.includes(name);
}

/**
 * @param {readonly string[]} args
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{ baseUrl: string, agentKey: string }}
 */
export function resolveOpsConfig(args, env = process.env) {
  const agentKey = (parseFlag(args, '--agent-key') ?? env.PRAEVENTIO_AGENT_KEY ?? '').trim();
  if (!agentKey) {
    throw new OpsCliError(
      'Missing agent key: set PRAEVENTIO_AGENT_KEY or pass --agent-key (HTTP API requires scoped agent_key per A1)',
      2,
    );
  }

  const rawBaseUrl = (parseFlag(args, '--api-url') ?? env.PRAEVENTIO_API_URL ?? '').trim();
  if (!rawBaseUrl) {
    throw new OpsCliError(
      'Missing API base URL: set PRAEVENTIO_API_URL or pass --api-url',
      2,
    );
  }

  let parsed;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new OpsCliError(`Invalid PRAEVENTIO_API_URL: ${rawBaseUrl}`, 2);
  }

  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !isLocal) {
    throw new OpsCliError('PRAEVENTIO_API_URL must use https:// for non-local hosts', 2);
  }

  return {
    baseUrl: parsed.toString().replace(/\/+$/, ''),
    agentKey,
  };
}

/**
 * @param {readonly string[]} argv
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, idGenerator?: () => string }} [deps={}]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runOpsCommand(argv, deps = {}) {
  const [group, action, ...rest] = argv;
  if (!group || !action) {
    throw new OpsCliError(
      'Usage: ops.mjs <ops|zk> <action> [--project <id>] [--id <nodeId>] [--depth <n>] [--idempotency-key <key>] [--dry-run]',
      2,
    );
  }

  if (
    FORBIDDEN_SUBCOMMANDS.has(group.toLowerCase()) ||
    FORBIDDEN_SUBCOMMANDS.has(action.toLowerCase())
  ) {
    throw new OpsCliError(
      `Command "${group} ${action}" is forbidden by ADR-0012 / ADR-0024`,
      3,
    );
  }

  const config = resolveOpsConfig(argv, deps.env ?? process.env);
  const fetchFn = deps.fetchImpl ?? fetch;
  const genId = deps.idGenerator ?? randomUUID;
  const dryRun = hasFlag(rest, '--dry-run');

  /**
   * @param {'GET' | 'POST'} method
   * @param {string} path
   * @param {Record<string, unknown>} [body]
   */
  const requestJson = async (method, path, body) => {
    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${config.agentKey}`,
      'X-Agent-Key': config.agentKey,
    };

    if (method === 'POST') {
      const idemKey = (parseFlag(rest, '--idempotency-key') ?? `ops-${genId()}`).trim();
      headers['Content-Type'] = 'application/json';
      headers['Idempotency-Key'] = idemKey;
    }

    const url = `${config.baseUrl}${path}`;
    if (dryRun) {
      return {
        dryRun: true,
        method,
        url,
        hasIdempotencyKey: Boolean(headers['Idempotency-Key']),
        body: body ?? null,
      };
    }

    const response = await fetchFn(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }

    if (!response.ok) {
      throw new OpsCliError(
        `API ${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 200)}`,
        1,
      );
    }

    return {
      ok: true,
      status: response.status,
      data: parsed,
    };
  };

  if (group === 'ops' && action === 'health') {
    return requestJson('GET', '/api/health');
  }

  if (group === 'zk' && action === 'neighborhood') {
    const projectId = parseFlag(rest, '--project');
    const centerNodeId = parseFlag(rest, '--id');
    const depthRaw = parseFlag(rest, '--depth') ?? '2';
    const maxDepth = Number.parseInt(depthRaw, 10);

    if (!projectId || !centerNodeId) {
      throw new OpsCliError('zk neighborhood requires --project <id> and --id <nodeId>', 2);
    }
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 5) {
      throw new OpsCliError('--depth must be an integer between 1 and 5', 2);
    }

    return requestJson('POST', '/api/zettelkasten/neighborhood', {
      projectId,
      centerNodeId,
      maxDepth,
    });
  }

  if (group === 'ops' && action === 'emit-event') {
    const projectId = parseFlag(rest, '--project');
    const type = parseFlag(rest, '--type');
    if (!projectId || !type) {
      throw new OpsCliError('ops emit-event requires --project <id> and --type <eventType>', 2);
    }
    return requestJson('POST', '/api/system-events/emit', {
      event: {
        id: `evt-${genId()}`,
        projectId,
        type,
        timestamp: new Date().toISOString(),
      },
    });
  }

  throw new OpsCliError(`Unknown command: ${group} ${action}`, 2);
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  runOpsCommand(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((err) => {
      const exitCode = err instanceof OpsCliError ? err.exitCode : 1;
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
      process.exit(exitCode);
    });
}
