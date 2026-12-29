// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { isValidGraphLayer, resolveGraphLayer } from './graphLayer';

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
