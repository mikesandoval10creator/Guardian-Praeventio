// SPDX-License-Identifier: MIT
//
// PR 1A-2 — puente ontológico entre el grafo ZK y los tipos de la UI.
//
// Cierra los 2 fallbacks SILENCIOSOS que quedaban en el repo:
//
//   1. `incidentPostmortem.ts:151`  →  `INCIDENT_TYPE_TO_NORM[key] ?? FALLBACK_ANCHOR`
//      Asignaba 'norma-DS-594' a CUALQUIER tipo desconocido (un tipo nuevo
//      del catálogo quedaba anclado a la norma equivocada, en silencio).
//
//   2. `SmartConnectionsPanel.tsx:96` → `enumMatch ?? NodeType.RISK`
//      Convertía cualquier `nodeKind` sin match en 'Riesgo' (una lección
//      aprendida sin match se dibujaba como un riesgo).
//
// PR F6-1 — ambos llamadores (`incidentPostmortem.ts` y
// `SmartConnectionsPanel.tsx`) migran a este módulo; `null` en vez de un
// fallback es el contrato: la ausencia de dato es un dato.
//
// Implementación pura: sin React, sin Firestore.

import { NodeType } from '../../../types';

/** El anchor normativo que se usaba como fallback silencioso. */
export const FALLBACK_ANCHOR = 'norma-DS-594';

/**
 * Tipo de incidente (kebab-case) → norma ancla.
 * Cubre los 23 tipos canónicos (DS-594, DS-66, DS-43, Ley-16744, SUSESO,
 * ISO-45001). Un tipo desconocido NO recibe el fallback.
 */
const INCIDENT_TYPE_TO_NORM: Record<string, string> = {
  fall: 'norma-DS-594',
  'fall-from-height': 'norma-DS-594',
  'struck-by': 'norma-DS-594',
  'caught-in-between': 'norma-DS-594',
  'crush-event': 'norma-DS-594',
  'electric-arc-event': 'norma-DS-594',
  'fire-event': 'norma-DS-594',
  'explosion-event': 'norma-DS-594',
  'gas-release-event': 'norma-DS-66',
  'environmental-spill': 'norma-DS-43',
  'noise-overexposure-event': 'norma-DS-594',
  'exposure-acute': 'norma-DS-594',
  'exposure-chronic-flag': 'norma-DS-594',
  fatality: 'norma-Ley-16744',
  'lost-time-injury': 'norma-Ley-16744',
  'restricted-work-injury': 'norma-Ley-16744',
  'medical-treatment-injury': 'norma-Ley-16744',
  'first-aid-event': 'norma-Ley-16744',
  'overexertion-event': 'norma-SUSESO',
  'near-miss': 'norma-SUSESO',
  // PR F6-1 — entradas de auditoría preservadas al unificar desde incidentPostmortem.ts.
  'audit-finding': 'norma-ISO-45001',
  'audit-non-conformity': 'norma-ISO-45001',
  'iper-finding': 'norma-ISO-45001',
  // PR F8-3 anchor parity — 13 incident + 6 emergency protocol types emitted in
  // incidents.ts and EmergenciaAvanzada.tsx.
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

/** `nodeKind` (snake/kebab minúscula) → NodeType del enum es-CL. */
const NODE_KIND_TO_TYPE: Record<string, NodeType> = {
  worker: NodeType.WORKER,
  machine: NodeType.MACHINE,
  risk: NodeType.RISK,
  normative: NodeType.NORMATIVE,
  epp: NodeType.EPP,
  inspection: NodeType.INSPECTION,
  incident: NodeType.INCIDENT,
  task: NodeType.TASK,
  document: NodeType.DOCUMENT,
  finding: NodeType.FINDING,
  project: NodeType.PROJECT,
  control: NodeType.CONTROL,
  training: NodeType.TRAINING,
  lesson_learned: NodeType.LESSON_LEARNED,
  best_practice: NodeType.BEST_PRACTICE,
  emergency: NodeType.EMERGENCY,
  audit: NodeType.AUDIT,
  ergonomics: NodeType.ERGONOMICS,
  medicine: NodeType.MEDICINE,
  report: NodeType.REPORT,
  asset: NodeType.ASSET,
};

/**
 * Tipo de incidente → norma ancla. Devuelve `null` cuando el tipo no está
 * mapeado (antes: `FALLBACK_ANCHOR` silencioso, que anclaba a DS-594 un tipo
 * nuevo sin que nadie se enterara).
 */
export function resolveAnchorFromType(type: string | undefined | null): string | null {
  if (typeof type !== 'string') return null;
  const key = type.toLowerCase().trim();
  if (!key) return null;
  return Object.hasOwn(INCIDENT_TYPE_TO_NORM, key)
    ? INCIDENT_TYPE_TO_NORM[key]
    : null;
}

/**
 * `nodeKind` → `NodeType`. Devuelve `null` cuando no hay match (antes:
 * `NodeType.RISK`, que disfrazaba cualquier tipo desconocido de "Riesgo").
 */
export function resolveNodeTypeFromKind(nodeKind: string | undefined | null): NodeType | null {
  if (typeof nodeKind !== 'string') return null;
  const normalized = nodeKind.trim().toLowerCase();
  if (!normalized) return null;
  if (Object.hasOwn(NODE_KIND_TO_TYPE, normalized)) {
    return NODE_KIND_TO_TYPE[normalized];
  }
  const enumMatch = Object.values(NodeType).find(
    (value) => value.toLowerCase() === normalized,
  );
  return enumMatch ?? null;
}
