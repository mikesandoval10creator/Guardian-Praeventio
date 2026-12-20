// decision-wasm memory-bound — el módulo no debe crecer más allá del techo
// declarado (2 MiB, fijado en .cargo/config.toml con --max-memory) tras
// 10.000 ciclos consecutivos del kernel.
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

const CEILING_BYTES = 2 * 1024 * 1024;

test('memory ceiling is pinned at the linker level (2 MiB)', () => {
  const config = fs.readFileSync(path.join(crate, '.cargo', 'config.toml'), 'utf8');
  assert.match(config, /--max-memory=2097152/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['decision-wasm:build'], 'decision-wasm:build script missing');
  assert.ok(pkg.scripts['test:decision-wasm'], 'test:decision-wasm script missing');
});

test('module memory stays flat over 10 000 kernel cycles', { skip }, async () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const k = instance.exports;

  const inTs = k.alloc_f64(64);
  const inBpm = k.alloc_f32(64);
  const outTs = k.alloc_f64(2048);
  const outBpm = k.alloc_f32(2048);
  const outLen = k.alloc_u32(1);
  const outSev = k.alloc_u32(1);
  const T0 = 1_700_000_000_000;

  const before = k.memory.buffer.byteLength;
  for (let i = 0; i < 10_000; i++) {
    const status = k.eval_heart_rate_window(
      Number(inTs), Number(inBpm), 0,
      130 + (i % 5), T0 + i * 500,
      60_000, 3, 120, 180,
      Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev),
    );
    assert.equal(status, 0, `cycle ${i}: status ${status}`);
  }
  const after = k.memory.buffer.byteLength;
  assert.equal(after, before, `module memory grew during 10 000 cycles: ${before} -> ${after}`);
  assert.ok(after <= CEILING_BYTES, `module memory ${after} exceeds 2 MiB ceiling`);

  k.free_f64(inTs, 64); k.free_f32(inBpm, 64); k.free_f64(outTs, 2048);
  k.free_f32(outBpm, 2048); k.free_u32(outLen, 1); k.free_u32(outSev, 1);
});

test('memory.grow beyond the ceiling fails (VM-enforced maximum)', { skip }, async () => {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const k = instance.exports;
  const pages = k.memory.buffer.byteLength / 65536;
  assert.throws(() => k.memory.grow(4096), /RangeError|grow/i, 'grow beyond ceiling must fail');
  assert.equal(k.memory.buffer.byteLength / 65536, pages, 'failed grow must not change size');
});
