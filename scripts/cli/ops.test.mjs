// SPDX-License-Identifier: MIT
// OLA 3 · A3-b — Unit tests for HTTP operator CLI (ops.mjs).

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runOpsCommand, OpsCliError } from './ops.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEST_AGENT_KEY = 'agent-key-unit-fixture-001';

describe('A3-b — ops.mjs HTTP operator CLI', () => {
  it('never imports firebase-admin (architectural invariant)', () => {
    const src = readFileSync(resolve(HERE, 'ops.mjs'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]firebase-admin/);
    expect(src).not.toMatch(/require\(['"]firebase-admin/);
  });

  it('rejects requests when PRAEVENTIO_AGENT_KEY is missing', async () => {
    await expect(
      runOpsCommand(['ops', 'health'], {
        env: { PRAEVENTIO_API_URL: 'https://api.praeventio.cl' },
      }),
    ).rejects.toThrow(OpsCliError);
  });

  it('rejects non-HTTPS URLs for non-local hosts', async () => {
    await expect(
      runOpsCommand(['ops', 'health'], {
        env: {
          PRAEVENTIO_AGENT_KEY: TEST_AGENT_KEY,
          PRAEVENTIO_API_URL: 'http://api.praeventio.cl',
        },
      }),
    ).rejects.toThrow(/https/i);
  });

  it('blocks destructive and HealthVault subcommands (ADR-0012 / ADR-0024)', async () => {
    await expect(
      runOpsCommand(['ops', 'delete'], {
        env: {
          PRAEVENTIO_AGENT_KEY: TEST_AGENT_KEY,
          PRAEVENTIO_API_URL: 'https://api.praeventio.cl',
        },
      }),
    ).rejects.toThrow(/ADR-0012|ADR-0024/);

    await expect(
      runOpsCommand(['healthvault', 'list'], {
        env: {
          PRAEVENTIO_AGENT_KEY: TEST_AGENT_KEY,
          PRAEVENTIO_API_URL: 'https://api.praeventio.cl',
        },
      }),
    ).rejects.toThrow(/ADR-0012|ADR-0024/);
  });

  it('sends Authorization, X-Agent-Key, and mandatory Idempotency-Key on POST zk neighborhood', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ nodes: [{ id: 'n-1' }], edges: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const result = await runOpsCommand(
      ['zk', 'neighborhood', '--project', 'proj-1', '--id', 'ctrl-1', '--depth', '3'],
      {
        env: {
          PRAEVENTIO_AGENT_KEY: TEST_AGENT_KEY,
          PRAEVENTIO_API_URL: 'https://api.praeventio.cl',
        },
        fetchImpl: fetchMock,
        idGenerator: () => 'fixed-uuid-1',
      },
    );

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.praeventio.cl/api/zettelkasten/neighborhood');
    const headers = init.headers;
    expect(headers.Authorization).toBe(`Bearer ${TEST_AGENT_KEY}`);
    expect(headers['X-Agent-Key']).toBe(TEST_AGENT_KEY);
    expect(headers['Idempotency-Key']).toBe('ops-fixed-uuid-1');
  });

  it('supports --dry-run without performing HTTP I/O', async () => {
    const fetchMock = vi.fn();
    const result = await runOpsCommand(
      ['ops', 'emit-event', '--project', 'proj-1', '--type', 'audit.ping', '--dry-run'],
      {
        env: {
          PRAEVENTIO_AGENT_KEY: TEST_AGENT_KEY,
          PRAEVENTIO_API_URL: 'https://api.praeventio.cl',
        },
        fetchImpl: fetchMock,
        idGenerator: () => 'fixed-uuid-2',
      },
    );

    expect(result.dryRun).toBe(true);
    expect(result.hasIdempotencyKey).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
