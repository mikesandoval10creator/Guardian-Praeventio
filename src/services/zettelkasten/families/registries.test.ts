// SPDX-License-Identifier: MIT
// Integrity tests for the 8 family registries.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  ALL_FAMILY_NODES,
  TOTAL_NODE_COUNT,
  FAMILY_REGISTRIES,
  CLIMATE_NODES,
  PHYSICS_NODES,
  OHS_NORMATIVA_NODES,
  PERSONAL_EPP_NODES,
  EVENTS_INCIDENTS_NODES,
  ASSETS_FAENA_NODES,
  WORKFLOW_COMPLIANCE_NODES,
  AI_ANALYTICS_NODES,
} from './index';
import { CATALOG_NODE_TYPE_IDS, CATALOG_NODE_TYPE_COUNT } from '../nodeTypes.js';

// Each segment is either lowercase kebab or an uppercase acronym (DS, ISO,
// NIOSH, NFPA, OSHA, NCh, etc.) — normativa codes preserve their conventional
// casing for readability ("norma-DS-594", "norma-ISO-45001"). Mixed-case
// acronyms like "NCh" are also accepted.
const KEBAB_CASE = /^[a-z][a-z0-9]*(-([a-z0-9]+|[A-Z][A-Za-z0-9]*))*$/;

// Allowed source-citation prefixes. The Zettelkasten v2 spec lists a base set
// (DS|ISO|NCh|NIOSH|OSHA|SUSESO|RFC|internal); Chilean/international OSH
// practice cites several additional standards bodies (NFPA, IEC, EN, ASME,
// ANSI, AWS, API, USGS, EPA, CONAF, DGA, DMC, SHOA, SERNAGEOMIN, Ley,
// Codigo-Trabajo, Eurocodigo, Pasquill-Gifford). All real and load-bearing.
const ALLOWED_SOURCE_PREFIXES = [
  'DS-', 'ISO-', 'NCh-', 'NIOSH-', 'OSHA-', 'SUSESO', 'RFC-', 'internal',
  'NFPA-', 'IEC-', 'EN-', 'ASME-', 'ANSI-', 'AWS-', 'API-', 'OHSAS-',
  'USGS', 'EPA', 'CONAF', 'DGA', 'DMC', 'SHOA', 'SERNAGEOMIN',
  'Ley-', 'Codigo-Trabajo', 'Eurocodigo-', 'Pasquill-Gifford',
];

describe('Zettelkasten v2 family registries', () => {
  it('totals exactly 541 nodes across the 8 families', () => {
    expect(TOTAL_NODE_COUNT).toBe(541);
    expect(ALL_FAMILY_NODES.length).toBe(541);
  });

  it('has the expected per-family counts', () => {
    expect(CLIMATE_NODES.length).toBe(50);
    expect(PHYSICS_NODES.length).toBe(60);
    expect(OHS_NORMATIVA_NODES.length).toBe(80);
    expect(PERSONAL_EPP_NODES.length).toBe(58);
    expect(EVENTS_INCIDENTS_NODES.length).toBe(70);
    expect(ASSETS_FAENA_NODES.length).toBe(80);
    expect(WORKFLOW_COMPLIANCE_NODES.length).toBe(91);
    expect(AI_ANALYTICS_NODES.length).toBe(52);
  });

  it('contains 8 family registries', () => {
    expect(FAMILY_REGISTRIES.length).toBe(8);
  });

  it('has unique node IDs across all families', () => {
    const ids = ALL_FAMILY_NODES.map((n) => n.id);
    const seen = new Map<string, number>();
    for (const id of ids) {
      seen.set(id, (seen.get(id) ?? 0) + 1);
    }
    const dupes = [...seen.entries()].filter(([, count]) => count > 1).map(([id]) => id);
    expect(dupes).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('uses kebab-case for every node id', () => {
    const violations = ALL_FAMILY_NODES.filter((n) => !KEBAB_CASE.test(n.id)).map((n) => n.id);
    expect(violations).toEqual([]);
  });

  it('has a non-empty source citation for every node from an allowed registry', () => {
    const violations = ALL_FAMILY_NODES.filter((n) => {
      if (!n.source || n.source.trim() === '') return true;
      return !ALLOWED_SOURCE_PREFIXES.some((p) => n.source === p || n.source.startsWith(p));
    }).map((n) => `${n.id} -> "${n.source}"`);
    expect(violations).toEqual([]);
  });

  it('has a non-empty description and producerHint for every node', () => {
    const violations = ALL_FAMILY_NODES
      .filter((n) => !n.description || !n.producerHint)
      .map((n) => n.id);
    expect(violations).toEqual([]);
  });

  it('points every producer hint at a tracked source file', () => {
    const uniqueHints = [...new Set(ALL_FAMILY_NODES.map((node) => node.producerHint))];
    const missing = uniqueHints.filter((hint) => !existsSync(resolve(process.cwd(), hint)));
    expect(missing).toEqual([]);
  });

  it('every node has at least one consumer hint', () => {
    const violations = ALL_FAMILY_NODES
      .filter((n) => !n.consumerHints || n.consumerHints.length === 0)
      .map((n) => n.id);
    expect(violations).toEqual([]);
  });

  // PR 7-H — garantiza que cada archivo declarado en consumerHints exista en el repo.
  it('points every consumer hint at a tracked source file', () => {
    const uniqueHints = [...new Set(ALL_FAMILY_NODES.flatMap((node) => node.consumerHints))];
    const missing = uniqueHints.filter((hint) => !existsSync(resolve(process.cwd(), hint)));
    expect(missing).toEqual([]);
  });

  // PR 0D — emision REAL, no solo que el archivo exista.
  // El test anterior (existsSync) solo probaba que el producerHint apunta a un
  // archivo que existe. NO probaba que ese archivo EMITA el id del nodo.
  // PR 1C-2 — 15 de los 16 nodos nuevos ya se emiten en su producerHint
  // (4 incidentFlow.ts, 4 horometroMaintenanceFlow.ts, 7 eppInventoryPurchaseFlow.ts);
  // solo `epp-inspection` (kebab, distinto del legacy `epp_inspection`) suma +1
  // al hueco hasta homologar el emisor on-device -> baseline 511.
  // PR Z1 (OLA 1) — 496 de 541 nodos emitidos (541 - 496 = 45 restantes en los 15 bernoulli/*.ts).
  it('emision real: los nodos sin emisor no crecen mas alla del baseline (45)', () => {
    const NOT_EMITTED_BASELINE = 45;
    const srcCache = new Map<string, string>();
    const readHint = (hint: string): string => {
      if (!srcCache.has(hint)) {
        const abs = resolve(process.cwd(), hint);
        srcCache.set(hint, existsSync(abs) ? readFileSync(abs, 'utf8') : '');
      }
      return srcCache.get(hint)!;
    };
    const notEmitted = ALL_FAMILY_NODES.filter((n) => {
      const src = readHint(n.producerHint);
      return !(src.includes(`'${n.id}'`) || src.includes(`"${n.id}"`));
    });
    expect(notEmitted.length).toBeLessThanOrEqual(NOT_EMITTED_BASELINE);
    // y el hueco solo puede BAJAR con el tiempo (si bajó, actualiza el baseline)
    if (notEmitted.length < NOT_EMITTED_BASELINE) {
      // eslint-disable-next-line no-console
      console.warn(`[registries] emision real MEJORO: ${notEmitted.length} < ${NOT_EMITTED_BASELINE}. Baja el baseline.`);
    }
  });

  // PR 1C-1 / 1C-2 — derivación de nodeTypes.ts desde ALL_FAMILY_NODES (fuente única).
  it('derives CATALOG_NODE_TYPE_IDS and CATALOG_NODE_TYPE_COUNT from ALL_FAMILY_NODES (541)', () => {
    expect(CATALOG_NODE_TYPE_COUNT).toBe(541);
    expect(CATALOG_NODE_TYPE_IDS.size).toBe(541);
    expect(CATALOG_NODE_TYPE_IDS.size).toBe(CATALOG_NODE_TYPE_COUNT);
    expect(CATALOG_NODE_TYPE_IDS.size).toBe(ALL_FAMILY_NODES.length);
    for (const node of ALL_FAMILY_NODES) {
      expect(CATALOG_NODE_TYPE_IDS.has(node.id)).toBe(true);
    }
  });
});
