import { describe, it, expect } from 'vitest';
import { stripComments } from '../../../scripts/zk-connectivity-ratchet.js';

describe('zk-connectivity-ratchet stripComments (Z3)', () => {
  it('does not let `/*` inside a `//` line comment swallow subsequent code (ChangeManagement.tsx case)', () => {
    const src = [
      '// API: /api/sprint-k/:projectId/moc/*',
      "const KIND = 'moc-change-request';",
      '/* real comment */',
    ].join('\n');

    const stripped = stripComments(src);
    expect(stripped).toContain("'moc-change-request'");
    expect(stripped).not.toContain('/api/sprint-k/:projectId/moc/*');
    expect(stripped).not.toContain('real comment');
  });

  it('preserves string literals that contain `//` or `/*`', () => {
    const src = "const URL = 'https://praeventio.net/api/*';";
    expect(stripComments(src)).toBe(src);
  });

  it('strips both block and line comments containing fake node IDs', () => {
    const src = [
      "/* 'fake-block-id' */",
      "// 'fake-line-id'",
      "const REAL = 'real-node-id';",
    ].join('\n');

    const stripped = stripComments(src);
    expect(stripped).not.toContain('fake-block-id');
    expect(stripped).not.toContain('fake-line-id');
    expect(stripped).toContain("'real-node-id'");
  });
});
