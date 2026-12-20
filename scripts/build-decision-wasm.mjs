#!/usr/bin/env node
/**
 * build-decision-wasm.mjs — compila el crate Rust `wasm/decision-core` a WASM
 * de forma reproducible.
 *
 * Espejo de `scripts/build-force-graph-wasm.mjs`:
 *   - `cargo build --release --target wasm32-unknown-unknown --locked --offline`
 *     contra el Cargo.lock commiteado (sin red, sin resolución nueva);
 *   - SHA-256 del `.wasm` → copia versionada por hash a `dist/`
 *     (`decision-core-<sha256>.wasm`), más `build-report.json`.
 *   - NO activa nada en el producto: `activatedInProduct: false`.
 *
 * Uso: node scripts/build-decision-wasm.mjs [--clean]
 *   --clean : borra target/ antes de compilar (verificación de determinismo).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const crateDir = path.join(repoRoot, 'wasm', 'decision-core');
const wasmRel = path.join('target', 'wasm32-unknown-unknown', 'release', 'decision_core.wasm');
const wasmPath = path.join(crateDir, wasmRel);
const distDir = path.join(crateDir, 'dist');

function resolveCargo() {
  const candidates = process.env.CARGO
    ? [process.env.CARGO]
    : ['cargo', path.join(process.env.USERPROFILE || '', '.cargo', 'bin', 'cargo.exe')];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  throw new Error('cargo not found: install Rust 1.99.1 (see wasm/decision-core/rust-toolchain.toml)');
}

function main() {
  for (const required of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']) {
    if (!fs.existsSync(path.join(crateDir, required))) {
      throw new Error(`missing ${required} in ${crateDir}`);
    }
  }
  const cargo = resolveCargo();
  const clean = process.argv.includes('--clean');
  if (clean) fs.rmSync(path.join(crateDir, 'target'), { recursive: true, force: true });

  const build = spawnSync(
    cargo,
    ['build', '--release', '--target', 'wasm32-unknown-unknown', '--locked', '--offline'],
    { cwd: crateDir, encoding: 'utf8' },
  );
  if (build.status !== 0) {
    process.stderr.write(build.stdout || '');
    process.stderr.write(build.stderr || '');
    throw new Error(`cargo build failed with exit ${build.status}`);
  }

  const bytes = fs.readFileSync(wasmPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  fs.mkdirSync(distDir, { recursive: true });
  const assetName = `decision-core-${sha256}.wasm`;
  fs.copyFileSync(wasmPath, path.join(distDir, assetName));
  const report = {
    module: 'decision-core',
    abiVersion: 1,
    sha256,
    sizeBytes: bytes.length,
    toolchain: '1.99.1 (rust-toolchain.toml)',
    target: 'wasm32-unknown-unknown',
    buildCommand: 'cargo build --release --target wasm32-unknown-unknown --locked --offline',
    activatedInProduct: false,
  };
  fs.writeFileSync(path.join(distDir, 'build-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`decision-core wasm built: ${assetName}`);
  console.log(`sha256=${sha256}`);
  console.log(`sizeBytes=${bytes.length}`);
  console.log('activatedInProduct=false');
}

main();
