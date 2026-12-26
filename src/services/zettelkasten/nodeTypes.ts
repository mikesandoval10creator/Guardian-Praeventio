// SPDX-License-Identifier: MIT
// Canonical Zettelkasten catalog node-type IDs derived from ALL_FAMILY_NODES.

import { ALL_FAMILY_NODES } from './families/index.js';

/**
 * PR 1C-1 — el conjunto de ids canónicos del catálogo ZK, derivado de ALL_FAMILY_NODES.
 * Fuente única: si el catálogo crece, esto crece solo (inmune a las 5 formas de declarar
 * nodos en los registries: `{ id }`, `ROW(`, `SENSOR(`, `SITE(`, `prefix`).
 */
export const CATALOG_NODE_TYPE_IDS: ReadonlySet<string> = new Set(
  ALL_FAMILY_NODES.map((n) => n.id),
);

export const CATALOG_NODE_TYPE_COUNT: number = ALL_FAMILY_NODES.length;

/**
 * PR 1C-3 — los 20 tipos que el allowlist acepta pero que NO están en el catálogo
 * (se emiten hoy: los 15 Bernoulli, safety-learning, epp_inspection, CLIMATE_RISK,
 * y los 2 alias investigation-opened / lesson-published).
 */
export const LEGACY_ACCEPTED_TYPE_IDS: readonly string[] = [
  'hidrante-pressure',
  'misting-suppression',
  'scaffold-uplift',
  'confined-space-vent',
  'gas-leak-anomaly',
  'mining-extraction',
  'hazmat-pipe',
  'structural-wind',
  'respirator-fatigue',
  'pulmonary-altitude',
  'micro-wind-energy',
  'slope-stability',
  'slam-mesh',
  'dike-hydrostatic',
  'gas-dispersion',
  'safety-learning',
  'epp_inspection',
  'CLIMATE_RISK',
  'investigation-opened',
  'lesson-published',
];

/**
 * PR 1C-3 — allowlist unificado: unión del catálogo canónico (528) + los 20 tipos
 * legacy que los emisores actuales envían en producción.
 */
export const ACCEPTED_NODE_TYPE_IDS: ReadonlySet<string> = new Set([
  ...CATALOG_NODE_TYPE_IDS,
  ...LEGACY_ACCEPTED_TYPE_IDS,
]);
