#!/usr/bin/env tsx
// scripts/zk-connectivity-ratchet.ts
//
// Ratchet de conectividad del Zettelkasten (PR 0D).
//
// Mide 10 metricas del grafo ZK y las congela en
// `scripts/zk-connectivity-baseline.json`, que SOLO PUEDE BAJAR en hueco
// (o SUBIR en cobertura). Mismo patron que connectivity-ratchet-baseline.json
// y any-ratchet.
//
//   npx tsx scripts/zk-connectivity-ratchet.ts            # check contra baseline
//   npx tsx scripts/zk-connectivity-ratchet.ts --write    # regenera baseline
//
// POR QUE NO AMPLIAMOS check-connectivity-ratchet.cjs:
//   su `exportsOf()` solo extrae PascalCase/`use*` (linea 78-82) — los 5
//   servicios ZK exportan funciones camelCase y NO los detectaria. Y `src/services/`
//   tiene 154 archivos con `export class` (clases de error, adaptadores) que
//   explotarian como falsos huerfanos. Este ratchet mide el universo ZK en su
//   propio script, con exports camelCase incluidos.
//
// LEE EL CATALOGO IMPORTANDO ALL_FAMILY_NODES (no parseando texto):
//   el catalogo tiene 5 formas de declarar ({id}, ROW(, SENSOR(, SITE(, prefix)
//   y un regex pierde 32 nodos (16 SENSOR + 16 SITE de assets-faena).
//
// GUARDA BIDIRECCIONAL (scripts/ratchet-exclusions.json):
//   si un archivo marcado como exento (privacy_adr0012 / karin_anonymity /
//   pre_auth / billing / orphan_zk_pending) IMPORTA useRiskEngine / writeNode /
//   serverWriteNodes, el check FALLA EN ROJO (no solo lo ignora).

import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_FAMILY_NODES } from '../src/services/zettelkasten/families/index.js';
import { EDGE_TYPES } from '../src/services/zettelkasten/edges.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const SRC = join(REPO_ROOT, 'src');
const BASELINE = join(REPO_ROOT, 'scripts', 'zk-connectivity-baseline.json');
const EXCLUSIONS = join(REPO_ROOT, 'scripts', 'ratchet-exclusions.json');

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

const files = walk(SRC).map((abs) => ({
  abs,
  rel: abs.replace(REPO_ROOT, '').replace(/\\/g, '/').replace(/^\//, ''),
  src: readFileSync(abs, 'utf8'),
}));

const ids = (ALL_FAMILY_NODES as readonly { id: string; producerHint: string }[]).map((n) => n.id);
const catalogTotal = ids.length;

// ── 1. nodeIdsCited: ids del catalogo citados FUERA de families/ ─────────
const outside = files.filter((f) => !f.rel.includes('/families/'));
const cited = new Set<string>();
for (const f of outside) {
  for (const id of ids) {
    if (f.src.includes(`'${id}'`) || f.src.includes(`"${id}"`)) cited.add(id);
  }
}
const nodeIdsCited = cited.size;

// ── 2/3/4. emision: cuantos nodos tienen su id literal en su producerHint ──
const hints = [...new Set((ALL_FAMILY_NODES as readonly { producerHint: string }[]).map((n) => n.producerHint))];
const hintCache = new Map<string, string>();
function hintSrc(h: string): string {
  if (!hintCache.has(h)) {
    const abs = resolve(REPO_ROOT, h);
    hintCache.set(h, existsSync(abs) ? readFileSync(abs, 'utf8') : '');
  }
  return hintCache.get(h)!;
}
let emitted = 0;
for (const n of ALL_FAMILY_NODES as readonly { id: string; producerHint: string }[]) {
  const src = hintSrc(n.producerHint);
  if (src.includes(`'${n.id}'`) || src.includes(`"${n.id}"`)) emitted++;
}
const nodesEmittedByHint = emitted;
const nodesNotEmitted = catalogTotal - emitted;
const producerFilesWithId = hints.filter((h) => {
  const src = hintSrc(h);
  return (ALL_FAMILY_NODES as readonly { id: string; producerHint: string }[]).some(
    (n) => n.producerHint === h && (src.includes(`'${n.id}'`) || src.includes(`"${n.id}"`)),
  );
}).length;

// ── 5/6/7. aristas: 13 tipos, cuantos tienen emisor real ────────────────
const edgesWithEmitter: string[] = [];
const edgesUnemitted: string[] = [];
for (const t of EDGE_TYPES as readonly string[]) {
  const re = new RegExp(`(type|edgeKind|label)\\s*:\\s*['"]${t}['"]`);
  const has = files.some((f) => {
    if (f.rel.endsWith('services/zettelkasten/edges.ts')) return false;
    if (f.rel.endsWith('services/zettelkasten/types.ts')) return false;
    return re.test(f.src);
  });
  (has ? edgesWithEmitter : edgesUnemitted).push(t);
}

// ── 8. orphanZkServices: servicios ZK con exports y 0 consumidores ───────
// exportsOf CAMELCASE incluido (lo que check-connectivity-ratchet NO detecta).
function exportsOf(src: string): string[] {
  const names = new Set<string>();
  const re1 = /export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z0-9_]+)/g;
  let m;
  while ((m = re1.exec(src))) names.add(m[1]);
  const re3 = /export\s*\{([^}]+)\}/g;
  while ((m = re3.exec(src))) {
    m[1].split(',').forEach((s) => {
      const n = s.trim().split(/\s+as\s+/).pop()?.trim();
      if (n) names.add(n);
    });
  }
  return [...names];
}
const zkFiles = files.filter((f) => f.rel.startsWith('src/services/zettelkasten/'));
const orphans: string[] = [];
// PR 1C-1 — las exclusiones con motivo `wired_next` o `public_api` NO cuentan
// como hueco: son API legitima o modulos que se conectan en un PR siguiente
// (`ontologyBridge.ts` 1A-2, `nodeTypes.ts` 1C-1). Las de `orphan_zk_pending`
// SI cuentan: esas son deuda real y el baseline debe verlas.
const EXEMPT_REASONS = new Set(['wired_next', 'public_api']);
const exemptPaths = new Set<string>();
if (existsSync(EXCLUSIONS)) {
  const exJson = JSON.parse(readFileSync(EXCLUSIONS, 'utf8')) as {
    exclusions?: Array<{ path: string; reason: string }>;
  };
  for (const e of exJson.exclusions ?? []) {
    if (EXEMPT_REASONS.has(e.reason)) exemptPaths.add(e.path);
  }
}

for (const f of zkFiles) {
  const syms = exportsOf(f.src);
  if (syms.length === 0) continue;
  // Un archivo esta referenciado si ALGUN otro archivo lo IMPORT eager
  // (import {X} from '.../<basename>' o import ... '.../<basename>.js').
  // NO basta con que el identificador aparezca: `neighbors` es un nombre de
  // variable local comun (KnowledgeGraph.tsx) y daba falso positivo.
  const base = f.rel.replace(/^.*\//, '').replace(/\.tsx?$/, '');
  const importRe = new RegExp(`from\\s+['"][^'"]*/${base}(?:\\.js)?['"]`);
  const referenced = files.some((o) => o.rel !== f.rel && importRe.test(o.src));
  if (!referenced && !exemptPaths.has(f.rel)) orphans.push(f.rel);
}

// ── 9. zkModuleConsumers: archivos fuera de zettelkasten/ que lo importan ─
const zkModuleConsumers = files.filter(
  (f) => !f.rel.startsWith('src/services/zettelkasten/') && /from ['"].*services\/zettelkasten\//.test(f.src),
).length;

// ── 10. canonicalKindCoverage: archivos que usan canonicalKind ───────────
const canonicalKindFiles = files.filter((f) => /canonicalKind/.test(f.src)).length;

const measured = {
  catalogTotal,
  nodeIdsCited,
  nodesEmittedByHint,
  nodesNotEmitted,
  producerFilesWithId,
  producerHintsTotal: hints.length,
  edgeTypesTotal: (EDGE_TYPES as readonly string[]).length,
  edgeTypesWithEmitter: edgesWithEmitter.length,
  edgeTypesUnemitted: edgesUnemitted.length,
  orphanZkServices: orphans.length,
  zkModuleConsumers,
  canonicalKindCoverage: canonicalKindFiles,
};

// ── guarda bidireccional de las exclusiones ─────────────────────────────
// Un archivo exento por privacidad/auth/billing NO debe importar el motor.
const FORBIDDEN_IMPORT = new RegExp(
  `from ['"][^'"]*(useRiskEngine|writeNode|serverWriteNodes)['"]`,
);
let exclusionsViolated = 0;
if (existsSync(EXCLUSIONS)) {
  const ex = JSON.parse(readFileSync(EXCLUSIONS, 'utf8')) as {
    exclusions: Array<{ path: string; reason: string }>;
  };
  for (const e of ex.exclusions ?? []) {
    if (e.reason === 'orphan_zk_pending' || e.reason === 'public_api') continue;
    const hit = files.find((f) => f.rel === e.path);
    if (hit && FORBIDDEN_IMPORT.test(hit.src)) {
      console.error(`[zk-ratchet] EXCLUIDO POR PRIVACIDAD IMPORTA EL MOTOR: ${e.path} (${e.reason})`);
      exclusionsViolated++;
    }
  }
}

// ── check / write ───────────────────────────────────────────────────────
const write = process.argv.includes('--write');
if (write) {
  const payload = {
    _doc:
      'Baseline del ratchet ZK (scripts/zk-connectivity-ratchet.ts). ' +
      'Cobertura (nodeIdsCited, nodesEmittedByHint, producerFilesWithId, ' +
      'edgeTypesWithEmitter, zkModuleConsumers, canonicalKindCoverage) solo puede SUBIR. ' +
      'Hueco (nodesNotEmitted, edgeTypesUnemitted, orphanZkServices) solo puede BAJAR. ' +
      'Regenerar con: npx tsx scripts/zk-connectivity-ratchet.ts --write',
    measuredAt: process.env.GIT_SHA ?? 'main',
    ...measured,
    orphanZkServicePaths: orphans.sort(),
    edgeTypesUnemittedList: edgesUnemitted.sort(),
  };
  writeFileSync(BASELINE, JSON.stringify(payload, null, 2) + '\n');
  console.log('[zk-ratchet] baseline escrito:', JSON.stringify(measured, null, 2));
  process.exit(exclusionsViolated ? 1 : 0);
}

if (!existsSync(BASELINE)) {
  console.log('[zk-ratchet] sin baseline todavia — corre --write para sembrarlo.');
  process.exit(exclusionsViolated ? 1 : 0);
}

const base = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, number>;
const mustGrow = [
  'nodeIdsCited',
  'nodesEmittedByHint',
  'producerFilesWithId',
  'edgeTypesWithEmitter',
  'zkModuleConsumers',
  'canonicalKindCoverage',
] as const;
const mustShrink = ['nodesNotEmitted', 'edgeTypesUnemitted', 'orphanZkServices'] as const;

const violations: string[] = [];
for (const k of mustGrow) {
  if ((measured[k] as number) < (base[k] ?? 0)) {
    violations.push(`REGRESION ${k}: ${measured[k]} < baseline ${base[k]}`);
  }
}
for (const k of mustShrink) {
  if ((measured[k] as number) > (base[k] ?? 0)) {
    violations.push(`EMPEORO ${k}: ${measured[k]} > baseline ${base[k]}`);
  }
}

if (exclusionsViolated) {
  violations.push(`${exclusionsViolated} exclusion(es) violan la guarda bidireccional`);
}

if (violations.length) {
  console.error('[zk-ratchet] FAIL:');
  violations.forEach((v) => console.error('  ' + v));
  console.error('\nPara regenerar (justificado): npx tsx scripts/zk-connectivity-ratchet.ts --write');
  process.exit(1);
}

console.log(
  `[zk-ratchet] PASS — ${measured.nodeIdsCited}/${measured.catalogTotal} ids citados, ` +
    `${measured.nodesEmittedByHint} nodos emitidos, ${measured.edgeTypesWithEmitter}/${measured.edgeTypesTotal} ` +
    `tipos de arista con emisor, ${measured.orphanZkServices} servicio(s) huerfano(s), ` +
    `canonicalKind en ${measured.canonicalKindCoverage} archivo(s).`,
);
