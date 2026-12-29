// TODO.md §16.2.2 — safety-critical doc types: NEVER last-write-wins.
//
// These tests pin the canonical set of doc types whose offline-sync
// conflicts MUST be diverted to human resolution (conflict_queue), plus
// the NodeType → safety-doc-type mapping the matrixSyncManager uses to
// classify queued RiskNode operations.

import { describe, it, expect } from 'vitest';
import {
  SAFETY_CRITICAL_DOC_TYPES,
  safetyDocTypeForNodeType,
  RESOLVER_DOC_TYPE_BY_SAFETY_TYPE,
  type SafetyCriticalDocType,
} from './safetyCriticalDocTypes';
import { ALWAYS_REQUIRES_HUMAN_RESOLUTION, requiresHumanResolution } from './conflictResolver';
import { NodeType } from '../../types';

describe('SAFETY_CRITICAL_DOC_TYPES (§16.2.2)', () => {
  it('contains exactly the 5 safety-critical doc types', () => {
    expect(Array.from(SAFETY_CRITICAL_DOC_TYPES).sort()).toEqual([
      'emergency_alert',
      'incident_report',
      'inspection',
      'medical_record',
      'training_completion',
    ]);
    expect(SAFETY_CRITICAL_DOC_TYPES.size).toBe(5);
  });

  it('every safety doc type maps to a conflictResolver DocType that ALWAYS requires human resolution', () => {
    for (const docType of SAFETY_CRITICAL_DOC_TYPES) {
      const resolverType = RESOLVER_DOC_TYPE_BY_SAFETY_TYPE[docType as SafetyCriticalDocType];
      expect(resolverType, `missing resolver mapping for ${docType}`).toBeTruthy();
      expect(ALWAYS_REQUIRES_HUMAN_RESOLUTION).toContain(resolverType);
      expect(requiresHumanResolution(resolverType)).toBe(true);
    }
    // And the mapping covers the resolver list completely (no orphan).
    expect(Object.values(RESOLVER_DOC_TYPE_BY_SAFETY_TYPE).sort()).toEqual(
      [...ALWAYS_REQUIRES_HUMAN_RESOLUTION].sort(),
    );
  });
});

describe('safetyDocTypeForNodeType', () => {
  it('maps the safety-critical NodeType values to their doc types', () => {
    expect(safetyDocTypeForNodeType(NodeType.INSPECTION)).toBe('inspection');
    expect(safetyDocTypeForNodeType(NodeType.INCIDENT)).toBe('incident_report');
    expect(safetyDocTypeForNodeType(NodeType.EMERGENCY)).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType(NodeType.MEDICINE)).toBe('medical_record');
    expect(safetyDocTypeForNodeType(NodeType.TRAINING)).toBe('training_completion');
  });

  it('returns null for non-critical node types (LWW path stays intact)', () => {
    expect(safetyDocTypeForNodeType(NodeType.FINDING)).toBeNull();
    expect(safetyDocTypeForNodeType(NodeType.WORKER)).toBeNull();
    expect(safetyDocTypeForNodeType(NodeType.TASK)).toBeNull();
    expect(safetyDocTypeForNodeType('whatever')).toBeNull();
    expect(safetyDocTypeForNodeType(undefined)).toBeNull();
  });

  // ── DUAL MAP: the canonical kebab-case ids ──────────────────────────
  // Before this, a kebab nodeType returned null and the sync pre-flush
  // guard classified the op as 'clean' -> last-write-wins over a
  // life-safety doc. Only the es-CL labels were classified.
  it('maps the canonical kebab-case CATALOG ids (in ALL_FAMILY_NODES, 512)', () => {
    expect(safetyDocTypeForNodeType('inspection-pre-task')).toBe('inspection');
    expect(safetyDocTypeForNodeType('inspection-equipment')).toBe('inspection');
    expect(safetyDocTypeForNodeType('inspection-area')).toBe('inspection');
    expect(safetyDocTypeForNodeType('incident-investigation-opened')).toBe('incident_report');
    expect(safetyDocTypeForNodeType('incident-investigation-closed')).toBe('incident_report');
    expect(safetyDocTypeForNodeType('medical-treatment-injury')).toBe('medical_record');
    expect(safetyDocTypeForNodeType('worker-medical-clearance')).toBe('medical_record');
    expect(safetyDocTypeForNodeType('training-induccion')).toBe('training_completion');
    expect(safetyDocTypeForNodeType('training-evacuacion')).toBe('training_completion');
    expect(safetyDocTypeForNodeType('evacuation-triggered')).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType('evacuation-completed')).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType('shelter-in-place-triggered')).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType('lockdown-triggered')).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType('rescue-team-dispatched')).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType('medevac-dispatched')).toBe('emergency_alert');
  });

  it('maps the emitted non-catalog kebab ids (CHAIN_TYPES)', () => {
    expect(safetyDocTypeForNodeType('incident-reported')).toBe('incident_report');
    expect(safetyDocTypeForNodeType('investigation-opened')).toBe('incident_report');
    expect(safetyDocTypeForNodeType('root-cause-identified')).toBe('incident_report');
    expect(safetyDocTypeForNodeType('microtraining-assigned')).toBe('training_completion');
    expect(safetyDocTypeForNodeType('microtraining-completed')).toBe('training_completion');
  });

  it('the es-CL map is untouched (no regression on the original 5)', () => {
    expect(safetyDocTypeForNodeType('Inspección')).toBe('inspection');
    expect(safetyDocTypeForNodeType('Incidente')).toBe('incident_report');
    expect(safetyDocTypeForNodeType('Emergencia')).toBe('emergency_alert');
    expect(safetyDocTypeForNodeType('Medicina')).toBe('medical_record');
    expect(safetyDocTypeForNodeType('Capacitación')).toBe('training_completion');
  });

  it('non-safety kebab ids still return null (no over-classification)', () => {
    // real catalog ids that are NOT safety-critical docs
    expect(safetyDocTypeForNodeType('near-miss')).toBeNull();
    expect(safetyDocTypeForNodeType('fire-event')).toBeNull();
    // alias that only exists after PR 1C homologation — must NOT be here
    expect(safetyDocTypeForNodeType('lesson-published')).toBeNull();
    expect(safetyDocTypeForNodeType('gas-release-event')).toBeNull();
  });
});
