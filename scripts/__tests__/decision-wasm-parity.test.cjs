// decision-wasm parity — el kernel Rust debe reproducir el TS byte a byte en
// severidad y en la ventana resultante (tolerancia 1e-5 en floats).
//
// Modo: `DECISION_WASM_REQUIRED=1` exige el .wasm (falla si falta); sin la
// variable, el suite se salta honestamente cuando no hay build local.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const crate = path.join(root, 'wasm', 'decision-core');
const wasmPath = path.join(crate, 'target', 'wasm32-unknown-unknown', 'release', 'decision_core.wasm');
const required = process.env.DECISION_WASM_REQUIRED === '1';
const bytes = fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath) : null;
const skip = bytes ? false : required ? false : 'optional run: build with npm run decision-wasm:build';

const T0 = 1_700_000_000_000;

async function loadTs() {
  const hr = await import(pathToFileURL(path.join(root, 'src/services/sensorBus/heartRateWindow.ts')).href);
  const md = await import(pathToFileURL(path.join(root, 'src/services/sensorBus/manDownCorrelation.ts')).href);
  return { hr, md };
}

async function wasmExports() {
  assert.ok(bytes, 'decision-core wasm missing: run npm run decision-wasm:build');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}

const SEV = ['info', 'warning', 'critical'];

/** Replay one heart-rate sequence through BOTH kernels step by step. */
async function replayHr(k, evaluateHeartRateWindow, seq, opts) {
  let tsWindow = [];
  let wasmWindow = [];
  for (let step = 0; step < seq.length; step++) {
    const [bpm, off] = seq[step];
    const sample = { bpm, atMs: T0 + off };
    const tsRes = evaluateHeartRateWindow(tsWindow, sample, opts);

    const n = wasmWindow.length;
    const inTs = k.alloc_f64(Math.max(n, 1));
    const inBpm = k.alloc_f32(Math.max(n, 1));
    const outTs = k.alloc_f64(2048);
    const outBpm = k.alloc_f32(2048);
    const outLen = k.alloc_u32(1);
    const outSev = k.alloc_u32(1);
    if (n > 0) {
      new Float64Array(k.memory.buffer, Number(inTs), n).set(wasmWindow.map((r) => r.atMs));
      new Float32Array(k.memory.buffer, Number(inBpm), n).set(wasmWindow.map((r) => r.bpm));
    }
    const status = k.eval_heart_rate_window(
      Number(inTs), Number(inBpm), n,
      bpm, sample.atMs,
      opts.windowMs, opts.minConfirmations, opts.elevatedAboveBpm, opts.criticalAboveBpm,
      Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev),
    );
    assert.equal(status, 0, `step ${step}: status ${status}`);
    const len = new Uint32Array(k.memory.buffer, Number(outLen), 1)[0];
    const sevCode = new Uint32Array(k.memory.buffer, Number(outSev), 1)[0];

    assert.equal(SEV[sevCode], tsRes.severity, `step ${step}: severity drift`);
    assert.equal(len, tsRes.window.length, `step ${step}: window length drift`);

    const got = [];
    if (len > 0) {
      const ts2 = new Float64Array(k.memory.buffer, Number(outTs), len);
      const bpm2 = new Float32Array(k.memory.buffer, Number(outBpm), len);
      for (let i = 0; i < len; i++) got.push({ atMs: ts2[i], bpm: bpm2[i] });
    }
    for (let i = 0; i < len; i++) {
      assert.equal(got[i].atMs, tsRes.window[i].atMs, `step ${step}: atMs drift @${i}`);
      assert.ok(Math.abs(got[i].bpm - tsRes.window[i].bpm) <= 1e-5, `step ${step}: bpm drift @${i}`);
    }
    wasmWindow = got;
    tsWindow = tsRes.window;

    k.free_f64(inTs, Math.max(n, 1));
    k.free_f32(inBpm, Math.max(n, 1));
    k.free_f64(outTs, 2048);
    k.free_f32(outBpm, 2048);
    k.free_u32(outLen, 1);
    k.free_u32(outSev, 1);
  }
}

test('heart-rate window: canonical sequences match TypeScript step by step', { skip }, async () => {
  const { hr } = await loadTs();
  const k = await wasmExports();
  const opts = hr.DEFAULT_HR_WINDOW_OPTIONS;
  const cases = [
    ['single elevated', [[130, 0]]],
    ['three sustained → warning', [[130, 0], [132, 10_000], [135, 20_000]]],
    ['single critical ceiling', [[195, 0]]],
    ['normal reading resets', [[130, 0], [132, 10_000], [72, 20_000]]],
    ['stale readings pruned', [[130, 0], [132, 30_000], [135, 120_000]]],
    ['boundary pruning (cutoff exclusive)', [[130, 0], [132, 60_000], [135, 61_000]]],
    ['exactly at threshold counts (>=)', [[120, 0], [120, 10_000], [120, 20_000]]],
  ];
  for (const [name, seq] of cases) {
    await replayHr(k, hr.evaluateHeartRateWindow, seq, opts);
  }
  // Custom options path (tighter window, lower threshold).
  await replayHr(k, hr.evaluateHeartRateWindow, [[110, 0], [112, 5_000], [114, 9_000]], {
    ...opts, windowMs: 10_000, elevatedAboveBpm: 100,
  });
});

test('heart-rate window: 1024-reading cap keeps newest readings, severity unchanged', { skip }, async () => {
  const { hr } = await loadTs();
  const k = await wasmExports();
  const opts = hr.DEFAULT_HR_WINDOW_OPTIONS;
  // 100 Hz elevated stream for 12 s = 1200 readings → TS window would be 1200.
  const seq = Array.from({ length: 1200 }, (_, i) => [130, i * 10]);
  await replayHrLimited(k, hr.evaluateHeartRateWindow, seq, opts);
});

/** Like replayHr but only asserts the cap semantics once >1024 readings exist. */
async function replayHrLimited(k, evaluateHeartRateWindow, seq, opts) {
  let tsWindow = [];
  let wasmWindow = [];
  for (let step = 0; step < seq.length; step++) {
    const [bpm, off] = seq[step];
    const sample = { bpm, atMs: T0 + off };
    const tsRes = evaluateHeartRateWindow(tsWindow, sample, opts);
    const n = wasmWindow.length;
    const inTs = k.alloc_f64(Math.max(n, 1));
    const inBpm = k.alloc_f32(Math.max(n, 1));
    const outTs = k.alloc_f64(2048);
    const outBpm = k.alloc_f32(2048);
    const outLen = k.alloc_u32(1);
    const outSev = k.alloc_u32(1);
    if (n > 0) {
      new Float64Array(k.memory.buffer, Number(inTs), n).set(wasmWindow.map((r) => r.atMs));
      new Float32Array(k.memory.buffer, Number(inBpm), n).set(wasmWindow.map((r) => r.bpm));
    }
    const status = k.eval_heart_rate_window(
      Number(inTs), Number(inBpm), n,
      bpm, sample.atMs,
      opts.windowMs, opts.minConfirmations, opts.elevatedAboveBpm, opts.criticalAboveBpm,
      Number(outTs), Number(outBpm), 2048, Number(outLen), Number(outSev),
    );
    assert.equal(status, 0);
    const len = new Uint32Array(k.memory.buffer, Number(outLen), 1)[0];
    const sev = SEV[new Uint32Array(k.memory.buffer, Number(outSev), 1)[0]];
    // Severity must always match TS even when the stored window is capped.
    assert.equal(sev, tsRes.severity, `step ${step}: severity drift under cap`);
    assert.ok(len <= 1024, `stored window exceeded cap: ${len}`);
    // The newest reading is always the sample just evaluated.
    const ts2 = new Float64Array(k.memory.buffer, Number(outTs), len);
    const bpm2 = new Float32Array(k.memory.buffer, Number(outBpm), len);
    if (len > 0) {
      assert.equal(ts2[len - 1], sample.atMs);
      assert.equal(bpm2[len - 1], bpm);
    }
    wasmWindow = Array.from({ length: len }, (_, i) => ({ atMs: ts2[i], bpm: bpm2[i] }));
    tsWindow = tsRes.window;
    k.free_f64(inTs, Math.max(n, 1));
    k.free_f32(inBpm, Math.max(n, 1));
    k.free_f64(outTs, 2048);
    k.free_f32(outBpm, 2048);
    k.free_u32(outLen, 1);
    k.free_u32(outSev, 1);
  }
}

test('man-down evidence: level and reason bits match TypeScript', { skip }, async () => {
  const { md } = await loadTs();
  const k = await wasmExports();
  const now = new Date(T0 + 60_000);
  const KIND = { fall: 0, inactivity: 1, ble_proximity: 2, battery: 3 };
  const SEVCODE = { info: 0, warning: 1, critical: 2 };
  const LEVEL = ['none', 'suspect', 'critical'];
  const BITS = {
    impact_detected: 1,
    sustained_immobility: 2,
    ble_disconnected: 4,
    battery_critical: 8,
  };

  const readings = (spec) => spec.map(([kind, at, severity]) => ({
    uid: 'u1', projectId: 'p1', workerUid: 'w1', kind, severity, at: new Date(at).toISOString(),
  }));

  const cases = [
    ['impact only → suspect', [['fall', T0 + 50_000, 'critical']]],
    ['impact + immobility → suspect', [
      ['fall', T0 + 50_000, 'critical'], ['inactivity', T0 + 55_000, 'warning'],
    ]],
    ['impact + immobility + ble → critical', [
      ['fall', T0 + 50_000, 'critical'], ['inactivity', T0 + 55_000, 'warning'],
      ['ble_proximity', T0 + 58_000, 'warning'],
    ]],
    ['impact + immobility + critical battery → critical', [
      ['fall', T0 + 50_000, 'critical'], ['inactivity', T0 + 55_000, 'warning'],
      ['battery', T0 + 57_000, 'critical'],
    ]],
    ['no impact → none', [['inactivity', T0 + 55_000, 'warning']]],
    ['stale impact (>60s) → none', [['fall', T0 - 20_000, 'critical']]],
  ];

  for (const [name, spec] of cases) {
    const evs = readings(spec);
    const tsRes = md.evaluateManDownEvidence(evs, now, { workerUid: 'w1', projectId: 'p1' });

    const len = evs.length;
    const kinds = k.alloc_u32(Math.max(len, 1));
    const ats = k.alloc_f64(Math.max(len, 1));
    const sevs = k.alloc_u32(Math.max(len, 1));
    const outLevel = k.alloc_u32(1);
    const outReasons = k.alloc_u32(1);
    if (len > 0) {
      new Uint32Array(k.memory.buffer, Number(kinds), len).set(evs.map((e) => KIND[e.kind]));
      new Float64Array(k.memory.buffer, Number(ats), len).set(evs.map((e) => new Date(e.at).getTime()));
      new Uint32Array(k.memory.buffer, Number(sevs), len).set(evs.map((e) => SEVCODE[e.severity]));
    }
    const status = k.eval_mandown_evidence(
      Number(kinds), Number(ats), Number(sevs), len, now.getTime(),
      Number(outLevel), Number(outReasons),
    );
    assert.equal(status, 0, `${name}: status ${status}`);
    const level = LEVEL[new Uint32Array(k.memory.buffer, Number(outLevel), 1)[0]];
    const bits = new Uint32Array(k.memory.buffer, Number(outReasons), 1)[0];
    const expectedBits = tsRes.reasons.reduce((acc, r) => acc | BITS[r], 0);

    assert.equal(level, tsRes.level, `${name}: level drift`);
    assert.equal(bits, expectedBits, `${name}: reason bits drift`);
    k.free_u32(kinds, Math.max(len, 1)); k.free_f64(ats, Math.max(len, 1));
    k.free_u32(sevs, Math.max(len, 1)); k.free_u32(outLevel, 1); k.free_u32(outReasons, 1);
  }
});
