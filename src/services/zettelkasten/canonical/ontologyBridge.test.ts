// SPDX-License-Identifier: MIT
//
// PR 1A-2 — tests de ontologyBridge: el fallback silencioso se volvió `null`.

import { describe, it, expect } from 'vitest';
import { NodeType } from '../../../types';
import {
  resolveAnchorFromType,
  resolveNodeTypeFromKind,
  FALLBACK_ANCHOR,
} from './ontologyBridge';
import { OHS_NORMATIVA_TRUNKS } from '../families/ohsNormativaNodeRegistry';

describe('resolveAnchorFromType (antes: pickAnchorFromType con ?? FALLBACK_ANCHOR)', () => {
  it('resuelve los tipos de incidente conocidos a su norma', () => {
    expect(resolveAnchorFromType('fall-from-height')).toBe('norma-DS-594');
    expect(resolveAnchorFromType('gas-release-event')).toBe('norma-DS-66');
    expect(resolveAnchorFromType('environmental-spill')).toBe('norma-DS-43');
    expect(resolveAnchorFromType('fatality')).toBe('norma-Ley-16744');
    expect(resolveAnchorFromType('overexertion-event')).toBe('norma-SUSESO');
    expect(resolveAnchorFromType('near-miss')).toBe('norma-SUSESO');
    expect(resolveAnchorFromType('restricted-work-injury')).toBe('norma-Ley-16744');
    expect(resolveAnchorFromType('audit-finding')).toBe('norma-ISO-45001');
    expect(resolveAnchorFromType('audit-non-conformity')).toBe('norma-ISO-45001');
    expect(resolveAnchorFromType('iper-finding')).toBe('norma-ISO-45001');
  });

  it('tolera mayúsculas y espacios (misma normalización que el original)', () => {
    expect(resolveAnchorFromType('  FALL-FROM-HEIGHT  ')).toBe('norma-DS-594');
  });

  it('devuelve null para un tipo desconocido (antes: FALLBACK_ANCHOR en silencio)', () => {
    expect(resolveAnchorFromType('tipo-nuevo-desconocido')).toBeNull();
    expect(resolveAnchorFromType('')).toBeNull();
    expect(resolveAnchorFromType(undefined)).toBeNull();
    expect(resolveAnchorFromType(null)).toBeNull();
  });

  it('no confunde claves de Object.prototype con un tipo', () => {
    expect(resolveAnchorFromType('toString')).toBeNull();
    expect(resolveAnchorFromType('constructor')).toBeNull();
    expect(resolveAnchorFromType('__proto__')).toBeNull();
  });

  it('el fallback histórico existe pero NO se aplica solo', () => {
    expect(FALLBACK_ANCHOR).toBe('norma-DS-594');
    // el punto: un desconocido NO recibe el fallback
    expect(resolveAnchorFromType('desconocido')).not.toBe(FALLBACK_ANCHOR);
  });

  it('mapea los 19 tipos F8-3 (13 incidentes + 6 protocolos) a troncales reales de OHS_NORMATIVA_TRUNKS', () => {
    const trunkIds = new Set(OHS_NORMATIVA_TRUNKS.map((t) => t.id));
    const expected: Record<string, string> = {
      'property-damage': 'norma-ISO-45001',
      'asphyxiation-risk-event': 'norma-OSHA-1910-146',
      'cut-laceration': 'norma-DS-594',
      'burn-thermal': 'norma-DS-594',
      'burn-chemical': 'norma-DS-43',
      'burn-electrical': 'norma-NCh-Elec-4',
      'odor-anomaly-report': 'norma-DS-594',
      'vibration-overexposure-event': 'norma-DS-594',
      'stop-work-issued': 'norma-ISO-45001',
      'stop-work-lifted': 'norma-ISO-45001',
      'sif-precursor': 'norma-ISO-45001',
      'safety-alert-broadcast': 'norma-DS-594',
      'falling-objects': 'norma-OSHA-1926-451',
      'evacuation-triggered': 'norma-DS-594',
      'evacuation-completed': 'norma-DS-594',
      'shelter-in-place-triggered': 'norma-DS-594',
      'lockdown-triggered': 'norma-DS-594',
      'rescue-team-dispatched': 'norma-OSHA-1910-146',
      'medevac-dispatched': 'norma-Ley-16744',
    };
    for (const [type, anchor] of Object.entries(expected)) {
      expect(trunkIds.has(anchor), `${type} -> ${anchor}`).toBe(true);
      expect(resolveAnchorFromType(type), type).toBe(anchor);
    }
  });
});

describe('resolveNodeTypeFromKind (antes: enumMatch ?? NodeType.RISK)', () => {
  it('resuelve los kinds mapeados', () => {
    expect(resolveNodeTypeFromKind('worker')).toBe(NodeType.WORKER);
    expect(resolveNodeTypeFromKind('incident')).toBe(NodeType.INCIDENT);
    expect(resolveNodeTypeFromKind('lesson_learned')).toBe(NodeType.LESSON_LEARNED);
    expect(resolveNodeTypeFromKind('best_practice')).toBe(NodeType.BEST_PRACTICE);
    expect(resolveNodeTypeFromKind('training')).toBe(NodeType.TRAINING);
  });

  it('tolera mayúsculas y espacios', () => {
    expect(resolveNodeTypeFromKind('  INCIDENT  ')).toBe(NodeType.INCIDENT);
  });

  it('hace match con los valores exactos del enum es-CL', () => {
    expect(resolveNodeTypeFromKind('inspección')).toBe(NodeType.INSPECTION);
    expect(resolveNodeTypeFromKind('hallazgo')).toBe(NodeType.FINDING);
    expect(resolveNodeTypeFromKind('capacitación')).toBe(NodeType.TRAINING);
  });

  it('devuelve null para un kind desconocido (antes: NodeType.RISK en silencio)', () => {
    expect(resolveNodeTypeFromKind('kind-que-no-existe')).toBeNull();
    expect(resolveNodeTypeFromKind('')).toBeNull();
    expect(resolveNodeTypeFromKind(undefined)).toBeNull();
    expect(resolveNodeTypeFromKind(null)).toBeNull();
  });

  it('no confunde claves de Object.prototype con un kind', () => {
    expect(resolveNodeTypeFromKind('toString')).toBeNull();
    expect(resolveNodeTypeFromKind('constructor')).toBeNull();
  });

  it('resuelve los 6 kinds estándar añadidos (emergency, audit, ergonomics, medicine, report, asset)', () => {
    expect(resolveNodeTypeFromKind('emergency')).toBe(NodeType.EMERGENCY);
    expect(resolveNodeTypeFromKind('audit')).toBe(NodeType.AUDIT);
    expect(resolveNodeTypeFromKind('ergonomics')).toBe(NodeType.ERGONOMICS);
    expect(resolveNodeTypeFromKind('medicine')).toBe(NodeType.MEDICINE);
    expect(resolveNodeTypeFromKind('report')).toBe(NodeType.REPORT);
    expect(resolveNodeTypeFromKind('asset')).toBe(NodeType.ASSET);
  });
});
