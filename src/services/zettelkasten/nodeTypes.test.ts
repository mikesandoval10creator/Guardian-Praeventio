// SPDX-License-Identifier: MIT
// PR 1C-3 — coherence tests for ACCEPTED_NODE_TYPE_IDS and VALID_ZK_NODE_TYPES.

import { describe, it, expect } from 'vitest';
import {
  CATALOG_NODE_TYPE_IDS,
  CATALOG_NODE_TYPE_COUNT,
  LEGACY_ACCEPTED_TYPE_IDS,
  ACCEPTED_NODE_TYPE_IDS,
} from './nodeTypes.js';
import { VALID_ZK_NODE_TYPES } from '../../server/routes/zettelkastenNodeTypes.js';
import { isKnownRiskNodeType } from './canonical/materializer.js';

describe('Zettelkasten unified node-type allowlist (PR 1C-3)', () => {
  it('unions the 528 catalog IDs with the 20 legacy emitted IDs without overlap', () => {
    expect(CATALOG_NODE_TYPE_COUNT).toBe(528);
    expect(CATALOG_NODE_TYPE_IDS.size).toBe(528);
    expect(LEGACY_ACCEPTED_TYPE_IDS).toHaveLength(20);

    const overlap = LEGACY_ACCEPTED_TYPE_IDS.filter((id) => CATALOG_NODE_TYPE_IDS.has(id));
    expect(overlap).toEqual([]);

    expect(ACCEPTED_NODE_TYPE_IDS.size).toBe(
      CATALOG_NODE_TYPE_IDS.size + LEGACY_ACCEPTED_TYPE_IDS.length,
    );
    expect(ACCEPTED_NODE_TYPE_IDS.size).toBe(548);
  });

  it('derives VALID_ZK_NODE_TYPES directly from ACCEPTED_NODE_TYPE_IDS', () => {
    expect(VALID_ZK_NODE_TYPES).toBe(ACCEPTED_NODE_TYPE_IDS);
    expect(VALID_ZK_NODE_TYPES.size).toBe(ACCEPTED_NODE_TYPE_IDS.size);

    for (const id of CATALOG_NODE_TYPE_IDS) {
      expect(VALID_ZK_NODE_TYPES.has(id)).toBe(true);
    }
    for (const id of LEGACY_ACCEPTED_TYPE_IDS) {
      expect(VALID_ZK_NODE_TYPES.has(id)).toBe(true);
    }

    expect(VALID_ZK_NODE_TYPES.has('unknown-untrusted-type')).toBe(false);
  });

  it('materializer isKnownRiskNodeType accepts the same 548 IDs (no drift)', () => {
    for (const id of ACCEPTED_NODE_TYPE_IDS) {
      expect(isKnownRiskNodeType(id)).toBe(true);
    }
    expect(isKnownRiskNodeType('unknown-untrusted-type')).toBe(false);
    expect(isKnownRiskNodeType('')).toBe(false);
    expect(isKnownRiskNodeType(undefined)).toBe(false);
  });
});
