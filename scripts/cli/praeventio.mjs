#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// praeventio CLI — hardened dev + admin tooling (A3-a).
//
// Usage:
//   node scripts/cli/praeventio.mjs <namespace> <command> [args] [options]
//
// Commands:
//   dev seed-tenant <tenantId> [--workers=10] [--dry-run]
//   dev flush-cache <ai|normativa|sentry|all> (--confirm | --dry-run)
//   dev simulate-emergency <sismic|fall|sos> --project=<projectId> [--dry-run]
//   dev export-tenant <tenantId>
//   admin grant-tier <customerId> <bronze|silver|gold|diamond> (--confirm | --dry-run)
//
// Safety invariants (A3-a):
//   - All `dev *` commands fail closed against production project IDs unless
//     FIRESTORE_EMULATOR_HOST is set or the project ID carries an explicit
//     non-prod marker (dev/staging/local/test/demo/sandbox/preview/emulator)
//     and NO prod marker.
//   - Destructive/privileged commands (`dev flush-cache`, `admin grant-tier`)
//     require `--confirm` (or `--dry-run` to preview without mutating).
//   - Every real mutation writes an `audit_logs` record.
//   - Note: HTTP operator subcommands (`praeventio ops ...`, `praeventio zk ...`)
//     arrive in OLA 3 (A3-b) once `agent_keys` (A1) and mandatory Idempotency-Key
//     (A8) are in place.
//
// Exit codes:
//   0 = success, 1 = user/safety error, 2 = runtime error.

import process from 'node:process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const NON_PROD_MARKER_RE =
  /(?:^|[-_])(dev|staging|stage|local|test|demo|sandbox|preview|emulator)(?:$|[-_])/i;
const PROD_MARKER_RE = /(?:^|[-_])prod(?:uction)?(?:$|[-_])/i;

function defaultLog(...args) {
  process.stdout.write(args.join(' ') + '\n');
}

function defaultError(...args) {
  process.stderr.write('[praeventio] ' + args.join(' ') + '\n');
}

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export function isAllowedDevProject(projectId, env = process.env) {
  if (typeof env?.FIRESTORE_EMULATOR_HOST === 'string' && env.FIRESTORE_EMULATOR_HOST.trim().length > 0) {
    return true;
  }
  if (typeof projectId !== 'string' || projectId.trim().length === 0) {
    return false;
  }
  const normalized = projectId.trim();
  if (PROD_MARKER_RE.test(normalized)) return false;
  return NON_PROD_MARKER_RE.test(normalized);
}

export function assertNonProductionProject(projectId, env = process.env) {
  if (!isAllowedDevProject(projectId, env)) {
    throw new CliUsageError(
      `Refusing to run dev command against project "${projectId ?? ''}". ` +
        'Set FIRESTORE_EMULATOR_HOST or target an explicit dev/staging/test project.',
    );
  }
}

async function resolveProjectEnv(env = process.env, loadEnv = true) {
  if (loadEnv) {
    const { default: dotenv } = await import('dotenv');
    dotenv.config({ path: resolve(__dirname, '../../.env') });
  }
  const projectId = env.GOOGLE_CLOUD_PROJECT;
  if (!projectId) {
    throw new CliUsageError('GOOGLE_CLOUD_PROJECT is not set. Source your .env or export it.');
  }
  return projectId;
}

// Lazy-load heavy deps so `--help` and arg-parsing never pay their cost.
async function loadFirebaseAdmin() {
  const projectId = await resolveProjectEnv(process.env, true);
  const admin = await import('firebase-admin');
  if (admin.apps.length === 0) {
    admin.initializeApp({
      projectId,
      credential: admin.credential.applicationDefault(),
    });
  }
  return admin;
}

function getDeps(deps = {}) {
  const isInjected = typeof deps.loadAdmin === 'function';
  return {
    loadAdmin: deps.loadAdmin ?? loadFirebaseAdmin,
    env: deps.env ?? process.env,
    log: deps.log ?? defaultLog,
    error: deps.error ?? defaultError,
    isInjected,
  };
}

function isTruthyFlag(flags, key) {
  const v = flags?.[key];
  return v === true || v === 'true' || v === '1';
}

async function writeCliAudit(db, { action, projectId, details }) {
  await db.collection('audit_logs').add({
    action,
    module: 'cli',
    details,
    userId: null,
    userEmail: null,
    projectId: projectId ?? null,
    timestamp: new Date().toISOString(),
  });
}

// --------------------------------------------------------------------------
// argv parser (no dependency on yargs/commander — stdlib only).
// --------------------------------------------------------------------------
export function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (const a of argv) {
    if (a.startsWith('--')) {
      const [k, v = 'true'] = a.slice(2).split('=');
      out.flags[k] = v;
    } else {
      out._.push(a);
    }
  }
  return out;
}

// --------------------------------------------------------------------------
// Commands
// --------------------------------------------------------------------------

export async function cmdSeedTenant(args, rawDeps) {
  const deps = getDeps(rawDeps);
  const tenantId = args._[2];
  if (!tenantId) {
    throw new CliUsageError('Usage: dev seed-tenant <tenantId> [--workers=10] [--dry-run]');
  }
  const workers = parseInt(args.flags.workers ?? '10', 10);
  if (!Number.isFinite(workers) || workers < 1 || workers > 1000) {
    throw new CliUsageError('--workers must be an integer 1..1000');
  }

  const projectId = await resolveProjectEnv(deps.env, !deps.isInjected);
  assertNonProductionProject(projectId, deps.env);

  const dryRun = isTruthyFlag(args.flags, 'dry-run');
  if (dryRun) {
    deps.log(`[dry-run] Would seed tenant=${tenantId}, project=${tenantId}-demo, workers=${workers}, nodes=3`);
    return;
  }

  const admin = await deps.loadAdmin();
  const db = admin.firestore();

  deps.log(`[seed] tenantId=${tenantId} workers=${workers}`);

  await db.collection('orgs').doc(tenantId).set(
    {
      tenantId,
      name: `Demo Tenant ${tenantId}`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      industry: 'Construction',
      tier: 'silver',
    },
    { merge: true },
  );

  const demoProjectId = `${tenantId}-demo`;
  const projectRef = db.collection('projects').doc(demoProjectId);
  await projectRef.set(
    {
      tenantId,
      name: 'Demo Project',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      status: 'active',
    },
    { merge: true },
  );

  const batch = db.batch();
  for (let i = 0; i < workers; i++) {
    const ref = db.collection('workers').doc(`${tenantId}-worker-${i}`);
    batch.set(ref, {
      tenantId,
      projectId: demoProjectId,
      name: `Worker ${i + 1}`,
      role: i % 5 === 0 ? 'supervisor' : 'operator',
      rut: `${10_000_000 + i}-${(i % 10).toString()}`,
      active: true,
    });
  }
  await batch.commit();

  const nodes = [
    { type: 'Riesgo', title: 'Caída de altura', tags: ['Crítico'] },
    { type: 'Control', title: 'Arnés y línea de vida', tags: ['EPP'] },
    { type: 'Tarea', title: 'Inspección diaria de andamios', tags: [] },
  ];
  for (const n of nodes) {
    await db.collection('nodes').add({
      ...n,
      projectId: demoProjectId,
      tenantId,
      description: `Seeded by praeventio CLI for ${tenantId}`,
      metadata: { geo: null },
      connections: [],
      schemaVersion: 4,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  await writeCliAudit(db, {
    action: 'cli.dev.seed-tenant',
    projectId: demoProjectId,
    details: { tenantId, workers, nodes: nodes.length, targetGcpProject: projectId },
  });

  deps.log(`[seed] OK — created tenant, 1 project, ${workers} workers, ${nodes.length} nodes.`);
}

export async function cmdFlushCache(args, rawDeps) {
  const deps = getDeps(rawDeps);
  const type = args._[2];
  const VALID = ['ai', 'normativa', 'sentry', 'all'];
  if (!type || !VALID.includes(type)) {
    throw new CliUsageError(`Usage: dev flush-cache <${VALID.join('|')}> (--confirm | --dry-run)`);
  }

  const projectId = await resolveProjectEnv(deps.env, !deps.isInjected);
  assertNonProductionProject(projectId, deps.env);

  const targets =
    type === 'all'
      ? ['ai_cache', 'normativa_cache', 'sentry_cache']
      : [`${type}_cache`];

  const dryRun = isTruthyFlag(args.flags, 'dry-run');
  if (dryRun) {
    deps.log(`[dry-run] Would flush collections: ${targets.join(', ')} (up to 500 docs each)`);
    return;
  }
  if (!isTruthyFlag(args.flags, 'confirm')) {
    throw new CliUsageError(
      `Refusing destructive dev flush-cache (${type}) without --confirm. Preview first with --dry-run.`,
    );
  }

  const admin = await deps.loadAdmin();
  const db = admin.firestore();

  const deletedByCollection = {};
  for (const col of targets) {
    const snap = await db.collection(col).limit(500).get();
    if (snap.empty) {
      deletedByCollection[col] = 0;
      deps.log(`[flush] ${col}: empty.`);
      continue;
    }
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    deletedByCollection[col] = snap.size;
    deps.log(`[flush] ${col}: deleted ${snap.size} docs.`);
  }

  await writeCliAudit(db, {
    action: 'cli.dev.flush-cache',
    projectId: null,
    details: { type, deletedByCollection, targetGcpProject: projectId },
  });
}

export async function cmdSimulateEmergency(args, rawDeps) {
  const deps = getDeps(rawDeps);
  const type = args._[2];
  const VALID = ['sismic', 'fall', 'sos'];
  if (!type || !VALID.includes(type)) {
    throw new CliUsageError(
      `Usage: dev simulate-emergency <${VALID.join('|')}> --project=<projectId> [--dry-run]`,
    );
  }
  const targetProjectId = args.flags.project;
  if (!targetProjectId || typeof targetProjectId !== 'string' || targetProjectId.trim().length === 0) {
    throw new CliUsageError(
      `Usage: dev simulate-emergency <${VALID.join('|')}> --project=<projectId> [--dry-run]`,
    );
  }

  const gcpProjectId = await resolveProjectEnv(deps.env, !deps.isInjected);
  assertNonProductionProject(gcpProjectId, deps.env);

  const eventId = `sim-${type}-${Date.now()}`;
  const dryRun = isTruthyFlag(args.flags, 'dry-run');
  if (dryRun) {
    deps.log(`[dry-run] Would write synthetic ${type} event to projects/${targetProjectId}/emergency_events/${eventId}`);
    return;
  }

  const admin = await deps.loadAdmin();
  const db = admin.firestore();

  await db
    .collection('projects')
    .doc(targetProjectId)
    .collection('emergency_events')
    .doc(eventId)
    .set({
      eventId,
      projectId: targetProjectId,
      type,
      severity: type === 'sos' ? 'critical' : 'high',
      source: 'praeventio-cli',
      synthetic: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      payload:
        type === 'fall'
          ? { accel: 8.2, durationMs: 420 }
          : type === 'sismic'
            ? { magnitude: 6.1, depthKm: 35 }
            : { triggeredBy: 'cli' },
    });

  await writeCliAudit(db, {
    action: 'cli.dev.simulate-emergency',
    projectId: targetProjectId,
    details: { eventId, type, synthetic: true, targetGcpProject: gcpProjectId },
  });

  deps.log(`[emergency] injected ${type} event id=${eventId} project=${targetProjectId}`);
}

export async function cmdExportTenant(args, rawDeps) {
  const deps = getDeps(rawDeps);
  const tenantId = args._[2];
  if (!tenantId) {
    throw new CliUsageError('Usage: dev export-tenant <tenantId>');
  }
  const gcpProjectId = await resolveProjectEnv(deps.env, !deps.isInjected);
  assertNonProductionProject(gcpProjectId, deps.env);

  const admin = await deps.loadAdmin();
  const db = admin.firestore();

  const [org, projects, nodes] = await Promise.all([
    db.collection('orgs').doc(tenantId).get(),
    db.collection('projects').where('tenantId', '==', tenantId).get(),
    db.collection('nodes').where('tenantId', '==', tenantId).get(),
  ]);

  const dump = {
    exportedAt: new Date().toISOString(),
    tenantId,
    org: org.exists ? org.data() : null,
    projects: projects.docs.map((d) => ({ id: d.id, ...d.data() })),
    nodes: nodes.docs.map((d) => ({ id: d.id, ...d.data() })),
  };

  process.stdout.write(JSON.stringify(dump, null, 2));
}

export async function cmdGrantTier(args, rawDeps) {
  const deps = getDeps(rawDeps);
  const customerId = args._[2];
  const tier = args._[3];
  const VALID_TIERS = ['bronze', 'silver', 'gold', 'diamond'];
  if (!customerId || !tier || !VALID_TIERS.includes(tier)) {
    throw new CliUsageError(
      `Usage: admin grant-tier <customerId> <${VALID_TIERS.join('|')}> (--confirm | --dry-run)`,
    );
  }

  const dryRun = isTruthyFlag(args.flags, 'dry-run');
  if (dryRun) {
    deps.log(`[dry-run] Would grant tier=${tier} to customerId=${customerId}`);
    return;
  }
  if (!isTruthyFlag(args.flags, 'confirm')) {
    throw new CliUsageError(
      `Refusing privileged admin grant-tier (${customerId} -> ${tier}) without --confirm. Preview first with --dry-run.`,
    );
  }

  const gcpProjectId = await resolveProjectEnv(deps.env, !deps.isInjected);
  const admin = await deps.loadAdmin();
  const db = admin.firestore();

  await db.collection('customers').doc(customerId).set(
    {
      tier,
      tierGrantedAt: admin.firestore.FieldValue.serverTimestamp(),
      tierGrantedBy: 'praeventio-cli',
    },
    { merge: true },
  );

  await writeCliAudit(db, {
    action: 'cli.admin.grant-tier',
    projectId: null,
    details: { customerId, tier, targetGcpProject: gcpProjectId },
  });

  deps.log(`[admin] customerId=${customerId} → tier=${tier}`);
}

// --------------------------------------------------------------------------
// Entry
// --------------------------------------------------------------------------

function printHelp() {
  defaultLog(`praeventio — Guardian Praeventio dev/admin CLI (hardened A3-a)
Usage: praeventio <namespace> <command> [args] [--flag=value]

Namespaces & commands:
  dev seed-tenant <tenantId> [--workers=10] [--dry-run]
  dev flush-cache <ai|normativa|sentry|all> (--confirm | --dry-run)
  dev simulate-emergency <sismic|fall|sos> --project=<projectId> [--dry-run]
  dev export-tenant <tenantId>
  admin grant-tier <customerId> <bronze|silver|gold|diamond> (--confirm | --dry-run)

Safety guards:
  - All \`dev *\` commands fail closed on production project IDs unless
    FIRESTORE_EMULATOR_HOST is set.
  - \`dev flush-cache\` and \`admin grant-tier\` require \`--confirm\` (or \`--dry-run\`).
  - All real mutations record an entry in \`audit_logs\`.

Options:
  --dry-run      Preview planned mutations without writing/deleting.
  --confirm      Explicitly confirm destructive/privileged mutations.
  --project=ID   Target project ID (required for simulate-emergency).
  -h, --help     Show this message and exit.
  -v, --version  Print package version.

Env:
  GOOGLE_CLOUD_PROJECT            Firebase project id (required).
  FIRESTORE_EMULATOR_HOST         Allows dev commands against local emulator.
  GOOGLE_APPLICATION_CREDENTIALS  Service account JSON path (recommended).
`);
}

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8'));
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ns = args._[0];
  const cmd = args._[1];

  if (args.flags.help || args.flags.h || ns === 'help' || !ns) {
    printHelp();
    return;
  }
  if (args.flags.version || args.flags.v || ns === 'version') {
    defaultLog(`praeventio v${readVersion()}`);
    return;
  }

  try {
    if (ns === 'dev' && cmd === 'seed-tenant')        return await cmdSeedTenant(args);
    if (ns === 'dev' && cmd === 'flush-cache')        return await cmdFlushCache(args);
    if (ns === 'dev' && cmd === 'simulate-emergency') return await cmdSimulateEmergency(args);
    if (ns === 'dev' && cmd === 'export-tenant')      return await cmdExportTenant(args);
    if (ns === 'admin' && cmd === 'grant-tier')       return await cmdGrantTier(args);
  } catch (err) {
    if (err instanceof CliUsageError) {
      defaultError(err.message);
      process.exit(1);
    }
    defaultError('Command failed:', err && err.stack ? err.stack : String(err));
    process.exit(2);
  }

  defaultError(`Unknown command: ${ns} ${cmd ?? ''}`);
  printHelp();
  process.exit(1);
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase();

if (isDirectRun) {
  main();
}
