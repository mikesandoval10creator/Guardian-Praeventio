// decision-wasm fuzz / NaN boundary — toda entrada inválida debe devolver un
// código de estado entero (fail-closed) y NUNCA un trap (unreachable).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const crate = path.join(root, 'wasm', 'decision-core');
const wasmPath = path.join(crate, 'target', 'wasm32-unknown-unknown', 'release', 'decision_core.wasm');
const required = process.env.DECISION_WASM_REQUIRED === '1';
const bytes = fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath) : null;
const skip = bytes ? false : required ? false : 'optional run: build with npm run decision-wasm:build';

const INVALID = 1;
const TOO_SMALL = 2;

test('ABI exports and abi_version are present', { skip }, async () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const k = instance.exports;
  assert.equal(k.abi_version(), 1);
  for (const name of ['alloc_f32', 'alloc_f64', 'alloc_u32', 'free_f32', 'free_f64', 'free_u32',
    'eval_heart_rate_window', 'eval_mandown_evidence']) {
    assert.equal(typeof k[name], 'function', `missing export ${name}`);
  }
});

test('null pointers and non-finite scalars fail closed without trapping', { skip }, async () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const k = instance.exports;
  const outTs = k.alloc_f64(2048), outBpm = k.alloc_f32(2048);
  const outLen = k.alloc_u32(1), outSev = k.alloc_u32(1);
  const inTs = k.alloc_f64(4), inBpm = k.alloc_f32(4);

  // null output pointers
  assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 0, 130, 1, 60_000, 3, 120, 180,
    0, Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
  // null input with len > 0
  assert.equal(k.eval_heart_rate_window(0, 0, 3, 130, 1, 60_000, 3, 120, 180,
    Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
  // NaN / Infinity scalars
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 0, bad, 1, 60_000, 3, 120, 180,
      Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
    assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 0, 130, bad, 60_000, 3, 120, 180,
      Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
    assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 0, 130, 1, bad, 3, 120, 180,
      Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
  }
  // len over the cap
  assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 1_000_000, 130, 1, 60_000, 3, 120, 180,
    Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
  // zero/negative window
  assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 0, 130, 1, 0, 3, 120, 180,
    Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev)), INVALID);
  // out_cap smaller than the stored window → BUFFER_TOO_SMALL
  assert.equal(k.eval_heart_rate_window(Number(inTs), Number(inBpm), 0, 130, 1, 60_000, 3, 120, 180,
    Number(outTs), Number(outBpm), 0, Number(outLen), Number(outSev)), TOO_SMALL);

  k.free_f64(outTs, 2048); k.free_f32(outBpm, 2048); k.free_u32(outLen, 1); k.free_u32(outSev, 1);
  k.free_f64(inTs, 4); k.free_f32(inBpm, 4);
});

test('man-down rejects unknown kinds and non-finite now, never traps', { skip }, async () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const k = instance.exports;
  const kinds = k.alloc_u32(2), ats = k.alloc_f64(2), sevs = k.alloc_u32(2);
  const outL = k.alloc_u32(1), outR = k.alloc_u32(1);
  new Uint32Array(k.memory.buffer, Number(kinds), 2).set([0, 99]);
  new Float64Array(k.memory.buffer, Number(ats), 2).set([1, 2]);
  new Uint32Array(k.memory.buffer, Number(sevs), 2).set([1, 1]);
  assert.equal(k.eval_mandown_evidence(Number(kinds), Number(ats), Number(sevs), 2, 10,
    Number(outL), Number(outR)), INVALID, 'unknown kind must fail closed');
  assert.equal(k.eval_mandown_evidence(Number(kinds), Number(ats), Number(sevs), 1, Number.NaN,
    Number(outL), Number(outR)), INVALID, 'NaN now must fail closed');
  k.free_u32(kinds, 2); k.free_f64(ats, 2); k.free_u32(sevs, 2);
  k.free_u32(outL, 1); k.free_u32(outR, 1);
});

test('allocator rejects zero and oversized requests', { skip }, async () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const k = instance.exports;
  assert.equal(k.alloc_f32(0), 0);
  assert.equal(k.alloc_f32(1_000_000), 0);
  assert.equal(k.alloc_f64(0), 0);
  assert.equal(k.alloc_u32(0), 0);
  // free on null is a safe no-op
  k.free_f32(0, 0);
  k.free_f64(0, 1);
  k.free_u32(0, 0);
});
