import type {
  DecisionRequest,
  DecisionResponse,
  HeartRateRequest,
  ManDownRequest,
} from './decisionWasmProtocol';
import { OK } from './decisionWasmProtocol';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<DecisionRequest | { type: 'initialize'; module: WebAssembly.Module }>) => void) | null;
  postMessage(response: DecisionResponse): void;
};

let module: WebAssembly.Module | undefined;

const KIND_CODES = { fall: 0, inactivity: 1, ble_proximity: 2, battery: 3 } as const;
const SEV_CODES = { info: 0, warning: 1, critical: 2 } as const;
const SEVERITIES = ['info', 'warning', 'critical'] as const;
const LEVELS = ['none', 'suspect', 'critical'] as const;
const REASON_BITS = [
  [1, 'impact_detected'],
  [2, 'sustained_immobility'],
  [4, 'ble_disconnected'],
  [8, 'battery_critical'],
] as const;
const MAX_HR_WINDOW = 1024;
const MAX_READINGS = 4096;

type Exports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  alloc_f64(len: number): number;
  alloc_f32(len: number): number;
  alloc_u32(len: number): number;
  free_f64(ptr: number, len: number): void;
  free_f32(ptr: number, len: number): void;
  free_u32(ptr: number, len: number): void;
  eval_heart_rate_window(
    tsPtr: number, bpmPtr: number, len: number,
    bpm: number, atMs: number, windowMs: number, minConfirmations: number,
    elevatedBpm: number, criticalBpm: number,
    outTs: number, outBpm: number, outCap: number,
    outLen: number, outSev: number,
  ): number;
  eval_mandown_evidence(
    kindsPtr: number, atsPtr: number, sevsPtr: number, len: number,
    nowMs: number, outLevel: number, outReasons: number,
  ): number;
};

function evalHeartRate(k: Exports, req: HeartRateRequest) {
  const n = req.window.length;
  if (n > MAX_HR_WINDOW * 8) throw new Error('decision_input_limit');

  const inTs = k.alloc_f64(n || 1);
  const inBpm = k.alloc_f32(n || 1);
  const outTs = k.alloc_f64(MAX_HR_WINDOW);
  const outBpm = k.alloc_f32(MAX_HR_WINDOW);
  const outLen = k.alloc_u32(1);
  const outSev = k.alloc_u32(1);
  if (!inTs || !inBpm || !outTs || !outBpm || !outLen || !outSev) {
    throw new Error('decision_alloc_failed');
  }
  try {
    if (n > 0) {
      new Float64Array(k.memory.buffer, inTs, n).set(req.window.map((r) => r.atMs));
      new Float32Array(k.memory.buffer, inBpm, n).set(req.window.map((r) => r.bpm));
    }
    const status = k.eval_heart_rate_window(
      inTs, inBpm, n,
      req.sample.bpm, req.sample.atMs,
      req.options.windowMs, req.options.minConfirmations,
      req.options.elevatedAboveBpm, req.options.criticalAboveBpm,
      outTs, outBpm, MAX_HR_WINDOW, outLen, outSev,
    );
    if (status !== OK) throw new Error(`decision_kernel_invalid_${status}`);
    const len = new Uint32Array(k.memory.buffer, outLen, 1).at(0) ?? 0;
    const sev = new Uint32Array(k.memory.buffer, outSev, 1).at(0) ?? 0;
    const window: Array<{ atMs: number; bpm: number }> = [];
    if (len > 0) {
      const ts = new Float64Array(k.memory.buffer, outTs, len);
      const bpm = new Float32Array(k.memory.buffer, outBpm, len);
      for (let i = 0; i < len; i++) {
        window.push({ atMs: ts.at(i) ?? 0, bpm: bpm.at(i) ?? 0 });
      }
    }
    return { kernel: 'heart-rate' as const, severity: SEVERITIES[sev] ?? 'info', window };
  } finally {
    k.free_f64(inTs, n || 1);
    k.free_f32(inBpm, n || 1);
    k.free_f64(outTs, MAX_HR_WINDOW);
    k.free_f32(outBpm, MAX_HR_WINDOW);
    k.free_u32(outLen, 1);
    k.free_u32(outSev, 1);
  }
}

function evalManDown(k: Exports, req: ManDownRequest) {
  const n = req.events.length;
  if (n > MAX_READINGS) throw new Error('decision_input_limit');

  const kinds = k.alloc_u32(n || 1);
  const ats = k.alloc_f64(n || 1);
  const sevs = k.alloc_u32(n || 1);
  const outLevel = k.alloc_u32(1);
  const outReasons = k.alloc_u32(1);
  if (!kinds || !ats || !sevs || !outLevel || !outReasons) {
    throw new Error('decision_alloc_failed');
  }
  try {
    if (n > 0) {
      new Uint32Array(k.memory.buffer, kinds, n).set(req.events.map((e) => KIND_CODES[e.kind]));
      new Float64Array(k.memory.buffer, ats, n).set(req.events.map((e) => e.atMs));
      new Uint32Array(k.memory.buffer, sevs, n).set(req.events.map((e) => SEV_CODES[e.severity]));
    }
    const status = k.eval_mandown_evidence(kinds, ats, sevs, n, req.nowMs, outLevel, outReasons);
    if (status !== OK) throw new Error(`decision_kernel_invalid_${status}`);
    const level = new Uint32Array(k.memory.buffer, outLevel, 1).at(0) ?? 0;
    const bits = new Uint32Array(k.memory.buffer, outReasons, 1).at(0) ?? 0;
    const reasons = REASON_BITS.filter(([bit]) => (bits & bit) !== 0).map(([, name]) => name);
    return { kernel: 'man-down' as const, level: LEVELS[level] ?? 'none', reasons };
  } finally {
    k.free_u32(kinds, n || 1);
    k.free_f64(ats, n || 1);
    k.free_u32(sevs, n || 1);
    k.free_u32(outLevel, 1);
    k.free_u32(outReasons, 1);
  }
}

scope.onmessage = ({ data }) => {
  if ((data as { type?: string })?.type === 'initialize') {
    module = (data as { module: WebAssembly.Module }).module;
    return;
  }
  scope.onmessage = null;
  try {
    if (!module) throw new Error('decision_not_initialized');
    const instance = new WebAssembly.Instance(module);
    const k = instance.exports as unknown as Exports;
    if (!(k.memory instanceof WebAssembly.Memory)) throw new Error('decision_invalid_abi');
    const req = data as DecisionRequest;
    const result =
      req.kernel === 'heart-rate' ? evalHeartRate(k, req) : evalManDown(k, req as ManDownRequest);
    scope.postMessage({ type: 'done', result } as DecisionResponse);
  } catch (error) {
    scope.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'decision_wasm_failed',
    });
  }
};
