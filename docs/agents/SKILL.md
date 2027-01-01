# Guardian Praeventio — Agent Operations Skill (`SKILL.md`)

Guide for AI agents interacting with **Guardian Praeventio** safely via MCP or the internal CLI.

## 1. Permitted Read-Only MCP Tools

The local STDIO MCP server (`bin/mcp-server.mjs`, compiled with `npm run build:mcp`) is **strictly read-only** and exposes up to 6 tools (all gated by session-local rate limiting and structured `audit_logs` once `A4` merges):

| Tool | Scope | Purpose |
| --- | --- | --- |
| `zk.getNode` | Tenant + node ID | Fetch a single Zettelkasten safety knowledge node |
| `zk.listNodes` | Tenant + optional filters | List Zettelkasten nodes within authorized scope |
| `zk.expandSubgraph` | Tenant + root node + depth | Bounded BFS traversal of related safety nodes |
| `legal.searchNormative` | Tenant + query | Public Chilean labor/SST regulation lookup |
| `zk.listEdges` | Tenant + project (opt-in) | Read-only typed causal relations (`PRAEVENTIO_MCP_TYPED_EDGES=1`) |
| `zk.analyzeProject` | Tenant + project (opt-in) | Client-side sampling analysis with strict citation checks |

**Do NOT** distribute `GOOGLE_APPLICATION_CREDENTIALS` or Service Accounts to external clients. Remote HTTP MCP with OAuth 2.1 + PKCE lands in **OLA 4 (`A7`)**.

## 2. Internal CLI (`scripts/cli/praeventio.mjs`)

`npm run cli` wraps `firebase-admin` and is **internal dev/admin tooling only**:

```bash
# Always preview mutations with --dry-run first
node scripts/cli/praeventio.mjs dev seed-tenant <tenantId> --workers=10 --dry-run
node scripts/cli/praeventio.mjs dev flush-cache ai --dry-run
node scripts/cli/praeventio.mjs dev simulate-emergency sos --project=<projectId> --dry-run
node scripts/cli/praeventio.mjs admin grant-tier <customerId> gold --dry-run
```

### Mandatory CLI Safety Rules
1. **Never run `dev *` commands against production.** `praeventio.mjs` fails closed unless `FIRESTORE_EMULATOR_HOST` is set or `GOOGLE_CLOUD_PROJECT` carries an explicit non-prod marker (`dev`, `staging`, `local`, `test`, `demo`, `sandbox`, `preview`, `emulator`) and no `prod`/`production` marker.
2. **Require explicit human approval before passing `--confirm`** to `dev flush-cache` or `admin grant-tier`.
3. **Every real mutation writes to `audit_logs`.** Never attempt to bypass audit logging.
4. **`simulate-emergency` requires `--project=<projectId>`** and writes strictly to `projects/{projectId}/emergency_events/{eventId}` (never the root collection).

> **Roadmap (`A3-b`, OLA 3):** Scoped HTTP operator subcommands (`praeventio ops ...`, `praeventio zk ... --json`) will route through Express RBAC, `agent_keys` (`A1`), and mandatory `Idempotency-Key` (`A8`). Agents must never use `firebase-admin` for day-to-day operations.

## 3. Mandatory `Idempotency-Key` for Mutating API Calls

Whenever invoking mutating HTTP API endpoints (or future B2D/agent-scoped routes), send a deterministic, unique `Idempotency-Key` header per logical operation (UUID v4 or event-derived key). Reusing a key with a different payload returns `422 idempotency_key_reused_with_different_params`.

## 4. Inviolable Architecture & Safety Prohibitions

Agents **MUST NEVER** attempt to bypass or implement workarounds around these accepted ADRs:

- **ADR-0012 (Health Data Sovereignty & No Clinical Diagnosis):** Never access `users/{uid}/health_vault`, infer clinical diagnoses, perform medical triage, or qualify occupational diseases.
- **ADR-0021 (Life-Safety Isolation):** Never call `/api/emergency/*` (`sos`, `notify-brigada`, `delivery`, `dispatch-summary`) with agent keys (`x-agent-key`, `Bearer agk_*`, `Bearer pk_*`, or agent-scoped identities). Emergency channels belong strictly to human workers and stay isolated from agent quotas.
- **ADR-0022 (No Push to State Agencies):** Never build or trigger automated submissions/webhooks to SUSESO, SISESAT, MINSAL, SII, OSHA, or mutualidades.
- **ADR-0024 (7-Year Legal Retention, No Discretionary Deletion):** Never delete safety/prevention compliance records (DS 594 / Ley 16.744). No MCP tool or CLI command may expose discretionary record deletion.
- **ADR-0011 (Digital Twin Triple-Gate):** Never expose Digital Twin site coordinates/assets outside the step-up verified authorization flow.
