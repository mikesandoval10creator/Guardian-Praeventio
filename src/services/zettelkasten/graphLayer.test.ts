// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
  isValidGraphLayer,
  resolveGraphLayer,
  mergeTwoLaneNodes,
  isMissingIndexError,
} from './graphLayer';

describe('graphLayer (F6-6a)', () => {
  it('validates only structural and event values', () => {
    expect(isValidGraphLayer('structural')).toBe(true);
    expect(isValidGraphLayer('event')).toBe(true);
    expect(isValidGraphLayer('other')).toBe(false);
    expect(isValidGraphLayer(null)).toBe(false);
    expect(isValidGraphLayer(undefined)).toBe(false);
  });

  it('classifies UI-created anchor types without canonicalKind or with v5 es-CL canonicalKind as structural', () => {
    for (const type of ['Normativa', 'Riesgo', 'Control', 'Trabajador', 'Activo', 'Proyecto', 'Documento']) {
      expect(resolveGraphLayer({ type }), `${type} (no kind)`).toBe('structural');
      expect(resolveGraphLayer({ type, canonicalKind: type }), `${type} (v5 kind)`).toBe('structural');
    }
  });

  it('classifies catalog structural IDs and prefixes as structural', () => {
    expect(resolveGraphLayer({ type: 'Control', canonicalKind: 'engineering-control' })).toBe('structural');
    expect(resolveGraphLayer({ type: 'Normativa', canonicalKind: 'norma-DS-594' })).toBe('structural');
    expect(resolveGraphLayer({ type: 'Zona de Seguridad', canonicalKind: 'site-faena' })).toBe('structural');
    expect(resolveGraphLayer({ type: 'Activo', canonicalKind: 'asset-grua' })).toBe('structural');
    expect(resolveGraphLayer({ type: 'Riesgo', canonicalKind: 'matriz-iper' })).toBe('structural');
    expect(resolveGraphLayer({ type: 'Documento', canonicalKind: 'procedimiento-trabajo-seguro' })).toBe('structural');
  });

  it('keeps event/alert/cron/telemetry catalog IDs in the event lane even when type is Riesgo/EPP/Documento', () => {
    expect(resolveGraphLayer({ type: 'Riesgo', canonicalKind: 'climate-risk' })).toBe('event');
    expect(resolveGraphLayer({ type: 'Riesgo', canonicalKind: 'heat-wave-window' })).toBe('event');
    expect(resolveGraphLayer({ type: 'Riesgo', sourceType: 'CLIMATE_RISK' })).toBe('event');
    expect(resolveGraphLayer({ type: 'EPP', canonicalKind: 'epp-replacement-due' })).toBe('event');
    expect(resolveGraphLayer({ type: 'Documento', canonicalKind: 'purchase-order-signed' })).toBe('event');
    expect(resolveGraphLayer({ type: 'Riesgo', canonicalKind: 'hidrante-pressure' })).toBe('event');
  });

  it('classifies operational event NodeTypes as event', () => {
    for (const type of ['Incidente', 'Hallazgo', 'Inspección', 'Auditoría', 'Asistencia', 'Emergencia', 'Tarea']) {
      expect(resolveGraphLayer({ type }), type).toBe('event');
    }
  });
});

describe('graphLayer two-lane helpers (F6-6b)', () => {
  it('merges old structural anchors with recent events, deduplicating with recent priority', () => {
    const structural = [
      { id: 'anchor-old', updatedAt: '2025-01-01T00:00:00.000Z', label: 'Norma DS 594' },
      { id: 'shared', updatedAt: '2026-06-01T00:00:00.000Z', label: 'stale' },
    ];
    const recent = [
      { id: 'shared', updatedAt: '2026-12-29T00:00:00.000Z', label: 'fresh' },
      { id: 'event-new', updatedAt: '2026-12-28T00:00:00.000Z', label: 'Alerta calor' },
      { id: 'no-ts', updatedAt: undefined, label: 'legacy' },
    ];
    const merged = mergeTwoLaneNodes(structural, recent);
    expect(merged.map((n) => n.id)).toEqual(['shared', 'event-new', 'anchor-old', 'no-ts']);
    expect(merged[0]?.label).toBe('fresh');
  });

  it('detects missing Firestore composite index errors only', () => {
    expect(isMissingIndexError({ code: 'failed-precondition', message: 'boom' })).toBe(true);
    expect(isMissingIndexError({ code: 'FAILED-PRECONDITION' })).toBe(true);
    expect(isMissingIndexError(new Error('The query requires an index.'))).toBe(true);
    expect(isMissingIndexError({ code: 'permission-denied', message: 'nope' })).toBe(false);
    expect(isMissingIndexError(null)).toBe(false);
    expect(isMissingIndexError(undefined)).toBe(false);
  });
});
