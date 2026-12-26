// Praeventio Guard — canonical Zettelkasten node-type allowlist.
//
// Single source of truth for the `type` field accepted by
// POST /api/zettelkasten/nodes. The production validator
// (`src/server/routes/zettelkasten.ts`) AND the supertest mirror
// (`src/__tests__/server/test-server.ts`) both import this set so they can
// NEVER drift — historically the mirror lagged the real route (it was missing
// `safety-learning` and `epp_inspection`), which let a write pass locally but
// be rejected in production.
//
// PR 1C-3 — derived directly from `ACCEPTED_NODE_TYPE_IDS` (union of the
// canonical catalog `CATALOG_NODE_TYPE_IDS` + the 20 legacy emitted types).

import { ACCEPTED_NODE_TYPE_IDS } from '../../services/zettelkasten/nodeTypes.js';

export const VALID_ZK_NODE_TYPES: ReadonlySet<string> = ACCEPTED_NODE_TYPE_IDS;
