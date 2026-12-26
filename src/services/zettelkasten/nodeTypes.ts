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
