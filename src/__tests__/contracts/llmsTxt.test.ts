import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = process.cwd();
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), 'utf8');

describe('public/llms.txt contract (A6)', () => {
  it('exists and starts with canonical H1 heading', () => {
    const filePath = resolve(repoRoot, 'public/llms.txt');
    expect(existsSync(filePath)).toBe(true);
    const content = readFileSync(filePath, 'utf8');
    expect(content.trimStart().startsWith('# Guardian Praeventio')).toBe(true);
  });

  it('documents Chilean regulatory coverage and public API pointers', () => {
    const content = read('public/llms.txt');
    for (const term of ['DS 44/2024', 'DS 594', 'Ley 16.744', 'Ley 21.643', 'Ley 21.719']) {
      expect(content).toContain(term);
    }
    expect(content).toContain('/api/b2d/v1');
    expect(content.toLowerCase()).toContain('openapi');
  });

  it('documents inviolable ADR boundaries (0012, 0021, 0022, 0024)', () => {
    const content = read('public/llms.txt');
    for (const adr of ['ADR-0012', 'ADR-0021', 'ADR-0022', 'ADR-0024']) {
      expect(content).toContain(adr);
    }
  });

  it('contains zero forbidden medical-diagnosis symbols or claims (ADR-0012 / precommit-medical-guard)', () => {
    const content = read('public/llms.txt');
    const forbidden = [
      /\binferDiagnosis\b/,
      /\bassessClinicalRisk\b/,
      /\bsuggestTreatment\b/,
      /\bpredictPathology\b/,
      /\bdiagnoseFromExam\b/,
      /\bcategorizeAsProfessional\b/,
      /\bcalificarComoLaboral\b/,
      /\binferOccupationalDisease\b/,
      /emite diagn[oó]sticos?\s+m[eé]dicos?/i,
      /realiza diagn[oó]sticos?\s+m[eé]dicos?/i,
    ];
    for (const pattern of forbidden) {
      expect(content).not.toMatch(pattern);
    }
  });

  it('links only to existing static files under public/', () => {
    const content = read('public/llms.txt');
    const matches = [...content.matchAll(/https:\/\/praeventio\.net\/([a-zA-Z0-9._-]+)/g)];
    expect(matches.length).toBeGreaterThanOrEqual(4);
    for (const m of matches) {
      const file = m[1]!;
      expect(existsSync(resolve(repoRoot, 'public', file)), `missing public/${file}`).toBe(true);
    }
  });

  it('server.ts serves /llms.txt explicitly with text/markdown or text/plain MIME type', () => {
    const serverSrc = read('server.ts');
    expect(serverSrc).toMatch(/app\.get\(['"]\/llms\.txt['"]/);
    expect(serverSrc).toMatch(/res\.type\(['"]text\/(?:markdown|plain)/);
    expect(serverSrc).toContain('public/llms.txt');
  });

  it('nginx.conf serves /llms.txt directly without SPA fallback to index.html or dropping security headers', () => {
    const nginxSrc = read('nginx.conf');
    const blockMatch = nginxSrc.match(/location\s*=\s*\/llms\.txt\s*\{([^}]*)\}/);
    expect(blockMatch, 'location = /llms.txt missing in nginx.conf').not.toBeNull();
    const block = blockMatch![1]!;
    expect(block).toContain('try_files $uri =404;');
    expect(block).not.toContain('index.html');
    // Leaving add_header out ensures nginx inherits all 5 server-level security headers.
    expect(block).not.toContain('add_header');
  });
});
