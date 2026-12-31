// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { AUDITS_ZK_NODE_META, buildAuditsZkSignal } from './Audits';
import type { AuditLifecycleZkNodeType } from '../services/zettelkasten/types';

describe('buildAuditsZkSignal (PR F9-5, zero PII)', () => {
  const ALL_KINDS = Object.keys(AUDITS_ZK_NODE_META) as AuditLifecycleZkNodeType[];

  it('builds valid payloads for all 4 audit lifecycle canonical IDs', () => {
    expect(ALL_KINDS).toHaveLength(4);
    for (const kind of ALL_KINDS) {
      const payload = buildAuditsZkSignal({
        projectId: 'proj-audit-1',
        kind,
        standard: 'ISO-45001',
        clause: '9.2',
      });
      expect(payload, kind).not.toBeNull();
      expect(payload?.type).toBe(kind);
      expect(payload?.connections).toEqual(['proj-audit-1']);
      expect(payload?.references).toEqual(['ISO-45001']);
      expect(payload?.metadata).toEqual({
        source: 'audits',
        standard: 'ISO-45001',
        clause: '9.2',
      });
    }
  });

  it('returns null when projectId is empty', () => {
    expect(buildAuditsZkSignal({ projectId: '', kind: 'audit-finding' })).toBeNull();
  });
});
