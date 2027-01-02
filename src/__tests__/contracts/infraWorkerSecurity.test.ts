// Contract test — Audit-2026-12-16 P1 (Etapa 9C #3).
//
// Prevents security regressions across the isolated Python/Docker workers
// under `infra/`:
//   1. Every Dockerfile under `infra/` must switch to a non-root `USER`
//      in its final runtime stage before `CMD`/`ENTRYPOINT`.
//   2. Every Python HTTP worker under `infra/` must verify Bearer tokens
//      with `hmac.compare_digest(...)` (constant-time comparison) and never
//      with `== EXPECTED_TOKEN` / `== WORKER_TOKEN`.

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = process.cwd();

function readRequired(relPath: string): string {
  const fullPath = resolve(repoRoot, relPath);
  expect(existsSync(fullPath), `${relPath} must exist`).toBe(true);
  return readFileSync(fullPath, 'utf8');
}

describe('Audit-2026-12-16 P1 — infra/ Dockerfiles run as non-root', () => {
  const dockerfiles = [
    'infra/dwg-converter/Dockerfile',
    'infra/usdz-converter/Dockerfile',
    'infra/photogrammetry-worker/Dockerfile',
  ];

  for (const relPath of dockerfiles) {
    it(`${relPath} declares a non-root USER in its final stage before CMD`, () => {
      const content = readRequired(relPath);
      const stages = content.split(/^FROM\s+/m);
      const finalStage = stages[stages.length - 1] ?? '';

      const userMatches = [...finalStage.matchAll(/^\s*USER\s+([^\s#]+)/gm)];
      expect(userMatches.length, `${relPath} must declare USER in final stage`).toBeGreaterThan(0);

      const lastUser = userMatches[userMatches.length - 1][1];
      expect(lastUser).not.toMatch(/^(?:root|0(?::0)?)$/i);

      const lastUserIdx = finalStage.lastIndexOf(userMatches[userMatches.length - 1][0]);
      const cmdIdx = finalStage.search(/^\s*(?:CMD|ENTRYPOINT)\b/m);
      expect(cmdIdx, `${relPath} must have CMD/ENTRYPOINT`).toBeGreaterThan(-1);
      expect(lastUserIdx).toBeLessThan(cmdIdx);
    });
  }
});

describe('Audit-2026-12-16 P1 — infra/ Python workers use hmac.compare_digest for Bearer auth', () => {
  const workers = [
    'infra/dwg-converter/server.py',
    'infra/usdz-converter/server.py',
    'infra/photogrammetry-worker/server.py',
    'infra/modal-photogrammetry/app.py',
  ];

  for (const relPath of workers) {
    it(`${relPath} imports hmac and uses hmac.compare_digest for token comparison`, () => {
      const content = readRequired(relPath);
      expect(content).toMatch(/^\s*import\s+hmac\b/m);
      expect(content).toMatch(/\bhmac\.compare_digest\s*\(/);
      expect(content).not.toMatch(/==\s*(?:EXPECTED_TOKEN|WORKER_TOKEN)\b/);
      expect(content).not.toMatch(/\b(?:EXPECTED_TOKEN|WORKER_TOKEN)\s*==/);
    });
  }
});
