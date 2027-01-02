#!/usr/bin/env tsx
// SPDX-License-Identifier: MIT
// §6-bis — CLI generator for Artemis ZK Test Map.
//
// Usage:
//   npx tsx scripts/gen-artemis-zk-map.ts          # human summary
//   npx tsx scripts/gen-artemis-zk-map.ts --json   # deterministic JSON test plan

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALL_FAMILY_NODES } from '../src/services/zettelkasten/families/index.js';
import {
  extractZkTestIdsFromSource,
  buildArtemisZkTestMap,
  type PageTestIdIndex,
} from '../src/services/zettelkasten/artemisTestMap.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const PAGES_DIR = join(REPO_ROOT, 'src', 'pages');

function scanPageTestIds(): PageTestIdIndex[] {
  if (!existsSync(PAGES_DIR)) return [];
  const entries = readdirSync(PAGES_DIR, { withFileTypes: true });
  const results: PageTestIdIndex[] = [];

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.tsx') || ent.name.endsWith('.test.tsx')) {
      continue;
    }
    const fullPath = join(PAGES_DIR, ent.name);
    const source = readFileSync(fullPath, 'utf8');
    const { summaryTestIds, actionTestIds } = extractZkTestIdsFromSource(source);
    if (summaryTestIds.length === 0 && actionTestIds.length === 0) continue;
    results.push({
      pageFile: `src/pages/${ent.name}`,
      summaryTestIds,
      actionTestIds,
    });
  }

  return results;
}

function main(): void {
  const pageIndexes = scanPageTestIds();
  const map = buildArtemisZkTestMap(ALL_FAMILY_NODES, pageIndexes);

  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(map, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `[artemis-zk-map] catalog=${map.totalCatalogNodes} nodes | mapped=${map.mappedNodeCount} nodes -> ${map.mappedPageCount} pages (${map.actionablePageCount} actionable Z4)\n`,
  );
}

main();
