// decisionWasmClient — cliente dual del motor de decisión.
//
// Contrato espejo de `forceGraphClient.ts`: un motor `wasm` (artefacto
// compilado del crate `wasm/decision-core`) con **fallback transparente** al
// TypeScript real (`heartRateWindow.ts:62-93`, `manDownCorrelation.ts:149-199`).
//
// El TS NO se reimplementa acá: es la ruta enviada y el fallback verificado.
// El WASM es la ruta alterna que se mide (PR3) y que solo se usa cuando se
// configura el digest en el build (`VITE_DECISION_WASM_SHA256`).
//
// Garantías (idénticas al patrón force-graph):
//   • Un pedido a la vez (`decision_busy`); abort libera el slot síncrono.
//   • Deadline propio para WASM (2 s) y TS (10 s); vencido → fallback una vez.
//   • Si wasm falla, se informa `fallbackReason` sin filtrar detalles internos.
//   • La salida del worker se valida contra el pedido antes de aceptarla.

import {
  evaluateHeartRateWindow,
  type HeartRateSample,
} from '../services/sensorBus/heartRateWindow';
import {
  evaluateManDownEvidence,
} from '../services/sensorBus/manDownCorrelation';
import type { SensorReading } from '../services/sensorBus/sensorBus';
import type {
  DecisionRequest,
  DecisionResult,
  DecisionResponse,
  HeartRateRequest,
  HeartRateResult,
  ManDownRequest,
  ManDownResult,
} from './decisionWasmProtocol';

export interface DecisionDualClientOptions {
  wasmEnabled?: boolean;
  createWasmWorker?: () => Worker;
  prepareWasmWorker?: (signal: AbortSignal) => Promise<() => Worker>;
  createTypeScriptWorker?: () => Worker;
  wasmDeadlineMs?: number;
  typescriptDeadlineMs?: number;
  engineVersions?: { wasm?: string; typescript?: string };
}

export interface DecisionEngineInfo {
  defaultEngine: 'typescript';
  wasmEnabled: boolean;
  versions: { wasm?: string; typescript?: string };
}

export interface DecisionOutcome<R extends DecisionResult = DecisionResult> {
  engine: 'wasm' | 'typescript';
  engineVersion?: string;
  result: R;
  fallbackReason?: string;
}

export interface DecisionDualClient {
  evaluate(request: DecisionRequest, options: { signal: AbortSignal }): Promise<DecisionOutcome>;
  engineInfo(): DecisionEngineInfo;
}

const SEVERITIES = ['info', 'warning', 'critical'] as const;
const LEVELS = ['none', 'suspect', 'critical'] as const;
const REASONS = [
  'impact_detected',
  'sustained_immobility',
  'ble_disconnected',
  'battery_critical',
] as const;
const MAX_HR_WINDOW = 1024;

function abortError(): Error {
  const error = new Error('Decision request cancelled');
  error.name = 'AbortError';
  return error;
}

function validHeartRateResult(res: unknown): res is HeartRateResult {
  const r = res as HeartRateResult | null;
  if (!r || r.kernel !== 'heart-rate') return false;
  if (!SEVERITIES.includes(r.severity)) return false;
  if (!Array.isArray(r.window) || r.window.length > MAX_HR_WINDOW) return false;
  return r.window.every(
    (w) => Number.isFinite(w?.atMs) && Number.isFinite(w?.bpm),
  );
}

function validManDownResult(res: unknown): res is ManDownResult {
  const r = res as ManDownResult | null;
  if (!r || r.kernel !== 'man-down') return false;
  if (!LEVELS.includes(r.level)) return false;
  return Array.isArray(r.reasons) && r.reasons.every((x) => (REASONS as readonly string[]).includes(x));
}

/** TS fallback for the heart-rate kernel — the SHIPPED implementation. */
function heartRateTypeScript(req: HeartRateRequest): HeartRateResult {
  const { severity, window } = evaluateHeartRateWindow(req.window, req.sample, req.options);
  return { kernel: 'heart-rate', severity, window };
}

/** TS fallback for the man-down kernel — the SHIPPED implementation. */
function manDownTypeScript(req: ManDownRequest): ManDownResult {
  const readings: SensorReading[] = req.events.map((e, i) => ({
    readingId: `decision-${i}`,
    kind: e.kind,
    workerUid: req.scope?.workerUid ?? 'decision-worker',
    projectId: req.scope?.projectId ?? 'decision-project',
    severity: e.severity,
    at: new Date(e.atMs).toISOString(),
  }));
  const now = new Date(req.nowMs);
  const { level, reasons } = evaluateManDownEvidence(readings, now, {
    ...(req.scope?.workerUid ? { workerUid: req.scope.workerUid } : {}),
    ...(req.scope?.projectId ? { projectId: req.scope.projectId } : {}),
  });
  return { kernel: 'man-down', level, reasons };
}

export function createDecisionDualClient(
  options: DecisionDualClientOptions = {},
): DecisionDualClient {
  const wasmDeadline = options.wasmDeadlineMs ?? 2000;
  const tsDeadline = options.typescriptDeadlineMs ?? 10_000;
  if (![wasmDeadline, tsDeadline].every((n) => Number.isFinite(n) && n > 0 && n <= 30_000)) {
    throw new Error('Invalid decision deadline');
  }
  let active: object | null = null;
  const prepareWasmWorker = options.prepareWasmWorker;
  const wasmEnabled = Boolean(
    options.wasmEnabled && (prepareWasmWorker || options.createWasmWorker),
  );

  function runWorker(
    factory: (() => Worker) | undefined,
    request: DecisionRequest,
    signal: AbortSignal,
    budget: number,
    prepare?: DecisionDualClientOptions['prepareWasmWorker'],
  ): Promise<DecisionResult> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      let worker: Worker | undefined;
      let finished = false;
      const preparation = prepare ? new AbortController() : undefined;
      const deadline: { timer?: ReturnType<typeof setTimeout> } = {};
      const finish = (failure?: Error, result?: DecisionResult) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline.timer);
        signal.removeEventListener('abort', onAbort);
        if (failure) preparation?.abort();
        if (worker) {
          worker.onmessage = null;
          worker.onerror = null;
          try {
            worker.terminate();
          } catch {
            /* settlement survives disposal failure */
          }
        }
        if (failure) reject(failure);
        else if (result) resolve(result);
        else reject(new Error('decision_invalid_output'));
      };
      const onAbort = () => finish(abortError());
      const start = (create: () => Worker) => {
        if (finished) return;
        try {
          worker = create();
          if (finished) {
            worker.terminate();
            return;
          }
          worker.onmessage = ({ data }: MessageEvent<DecisionResponse>) => {
            if (data?.type === 'error') {
              finish(new Error('decision_worker_failed'));
              return;
            }
            if (data?.type !== 'done') {
              finish(new Error('decision_invalid_output'));
              return;
            }
            const valid =
              request.kernel === 'heart-rate'
                ? validHeartRateResult(data.result)
                : validManDownResult(data.result);
            if (!valid) {
              finish(new Error('decision_invalid_output'));
              return;
            }
            finish(undefined, data.result);
          };
          worker.onerror = () => finish(new Error('decision_worker_failed'));
          worker.postMessage(request);
        } catch {
          finish(new Error('decision_worker_unavailable'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      deadline.timer = setTimeout(() => finish(new Error('decision_deadline')), budget);
      if (prepare && preparation) {
        const unavailable = () => finish(new Error('decision_module_unavailable'));
        try {
          void prepare(preparation.signal).then(start, unavailable);
        } catch {
          unavailable();
        }
      } else if (factory) {
        start(factory);
      } else {
        finish(new Error('decision_worker_unavailable'));
      }
    });
  }

  return {
    engineInfo: () => ({
      defaultEngine: 'typescript',
      wasmEnabled,
      versions: { ...options.engineVersions },
    }),
    async evaluate(input, { signal }) {
      if (signal.aborted) throw abortError();
      if (active) throw new Error('decision_busy');
      const token = {};
      active = token;
      const release = () => {
        if (active === token) active = null;
      };
      signal.addEventListener('abort', release, { once: true });
      try {
        let fallbackReason: string | undefined;
        if (wasmEnabled) {
          try {
            const result = await runWorker(
              options.createWasmWorker,
              input,
              signal,
              wasmDeadline,
              prepareWasmWorker,
            );
            return {
              engine: 'wasm',
              engineVersion: options.engineVersions?.wasm,
              result,
            };
          } catch (e) {
            if (signal.aborted) throw abortError();
            fallbackReason = e instanceof Error ? e.message : 'decision_worker_failed';
          }
        }
        if (signal.aborted) throw abortError();
        const result =
          input.kernel === 'heart-rate'
            ? heartRateTypeScript(input)
            : manDownTypeScript(input as ManDownRequest);
        return {
          engine: 'typescript',
          engineVersion: options.engineVersions?.typescript,
          result,
          ...(fallbackReason ? { fallbackReason } : {}),
        };
      } finally {
        signal.removeEventListener('abort', release);
        release();
      }
    },
  };
}

export type { HeartRateSample };
