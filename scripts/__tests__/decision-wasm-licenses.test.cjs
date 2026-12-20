// decision-wasm licenses + size — el crate no debe introducir dependencias y el
// binario debe caber en el presupuesto (mismo contrato que layout-wasm).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const crate = path.join(root, 'wasm', 'decision-core');
const read = (p) => fs.readFileSync(path.join(crate, p), 'utf8');

const wasmPath = path.join(crate, 'target', 'wasm32-unknown-unknown', 'release', 'decision_core.wasm');
const required = process.env.DECISION_WASM_REQUIRED === '1';
const bytes = fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath) : null;
const skip = bytes ? false : required ? false : 'optional run: build with npm run decision-wasm:build';

const SIZE_BUDGET_GZIP = 40 * 1024;

test('crate ships Cargo.lock, toolchain pin and an MIT license', () => {
  for (const f of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', '.gitignore', 'README.md']) {
    assert.ok(fs.existsSync(path.join(crate, f)), `missing ${f}`);
  }
  const cargo = read('Cargo.toml');
  assert.match(cargo, /license = "MIT"/);
  assert.match(cargo, /crate-type = \["cdylib", "rlib"\]/);
  assert.match(read('rust-toolchain.toml'), /channel = "1\.99\.1"/);
  assert.match(read('rust-toolchain.toml'), /targets = \["wasm32-unknown-unknown"\]/);
});

test('dependency surface stays empty (no third-party crates to audit)', () => {
  const lock = read('Cargo.lock');
  const packages = [...lock.matchAll(/^\[\[package\]\]\s*$([\s\S]*?)(?=^\[\[package\]\]|$(?![\s\S]))/gm)];
  assert.equal(packages.length, 1, `Cargo.lock must contain only the crate itself, got ${packages.length}`);
  assert.match(lock, /name = "decision_core"/);
  const cargo = read('Cargo.toml');
  assert.doesNotMatch(cargo, /^\[dependencies\]/m, 'crate must have no dependencies');
});

test('ABI is binary: no serde / JSON / wasm-bindgen in the crate', () => {
  for (const f of ['src/lib.rs', 'src/heart_rate.rs', 'src/mandown.rs']) {
    const src = read(f);
    assert.doesNotMatch(src, /wasm_bindgen|serde|serde_json/, `${f} must not pull JSON/wasm-bindgen`);
  }
});

test('built module stays under 40 KB gzip and emits 0 KB in the main bundle', { skip }, () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const gz = zlib.gzipSync(bytes).length;
  assert.ok(gz <= SIZE_BUDGET_GZIP, `wasm gzip ${gz} exceeds ${SIZE_BUDGET_GZIP}`);
  // Not wired into product in PR1: no source file references the new ABI.
  const probes = ['src/workers/forceGraphClient.ts', 'src/components/shared/KnowledgeGraph.tsx'];
  for (const f of probes) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(src, /decision_core|decision-core|eval_heart_rate_window/, `${f} must not reference decision-core ABI yet`);
  }
});
