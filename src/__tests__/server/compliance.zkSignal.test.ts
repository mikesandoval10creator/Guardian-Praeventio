// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
  COMPLIANCE_WORKFLOW_ZK_NODE_META,
  buildComplianceWorkflowZkSignal,
} from '../../server/routes/compliance.js';

const DS44_KINDS = [
  'acta-cphs',
  'plan-prevencion',
  'organigrama-prevencion',
  'comite-paritario-acta',
  'comite-paritario-eleccion',
  'comite-paritario-capacitacion',
  'derecho-saber',
  'derecho-saber-recibido',
  'odi-obligacion-informar',
  'reporte-mensual-cphs',
] as const;

describe('buildComplianceWorkflowZkSignal (PR F9-7, zero PII)', () => {
  it('builds valid zero-PII payloads for all 55 compliance/workflow catalog IDs', () => {
    const allKinds = Object.keys(COMPLIANCE_WORKFLOW_ZK_NODE_META) as Array<
      keyof typeof COMPLIANCE_WORKFLOW_ZK_NODE_META
    >;
    expect(allKinds).toHaveLength(55);

    for (const kind of allKinds) {
      const payload = buildComplianceWorkflowZkSignal({
        projectId: 'proj-comp-1',
        kind,
        status: 'vigente',
        period: '2026-Q4',
      });
      expect(payload, kind).not.toBeNull();
      expect(payload?.type).toBe(kind);
      expect(payload?.connections).toEqual(['proj-comp-1']);
      expect(payload?.metadata).toEqual({
        source: 'compliance-workflow',
        status: 'vigente',
        period: '2026-Q4',
      });
      expect(payload?.references).toEqual([COMPLIANCE_WORKFLOW_ZK_NODE_META[kind].reference]);
    }
  });

  it('cites DS 44/2024 on all CPHS, ODI and prevención entries (never repealed DS 40/54)', () => {
    for (const kind of DS44_KINDS) {
      const payload = buildComplianceWorkflowZkSignal({ projectId: 'proj-comp-1', kind });
      expect(payload?.references, kind).toEqual(['DS 44/2024']);
      expect(payload?.title, kind).toContain('DS 44/2024');
      expect(payload?.description, kind).not.toMatch(/DS[-\s]?(40|54)\b/i);
    }
  });

  it('returns null for blank projectId and normalizes empty optional metadata', () => {
    expect(
      buildComplianceWorkflowZkSignal({ projectId: '   ', kind: 'acta-cphs' }),
    ).toBeNull();
    const minimal = buildComplianceWorkflowZkSignal({
      projectId: 'proj-comp-1',
      kind: 'multa-recibida',
      status: '   ',
      period: '',
    });
    expect(minimal?.severity).toBe('high');
    expect(minimal?.metadata).toEqual({
      source: 'compliance-workflow',
      status: null,
      period: null,
    });
  });
});
