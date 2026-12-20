// decision-core — petición/respuesta tipada del kernel de decisión dual.
//
// Este módulo NO contiene lógica de decisión: define el contrato de datos entre
// el cliente (wasm o TypeScript) y los dos kernels (`heartRateWindow.ts:62-93`
// y `manDownCorrelation.ts:149-199`). Los arrays son los mismos que el ABI C
// consume — se cruzan como buffers tipados, nunca como JSON.
//
// Reglas (espejo de forceGraphWorker.ts):
//   • El kernel de corazón evalúa UNA lectura contra la ventana previa; el
//     evaluador TS (heartRateWindow.ts) es la definición, el WASM su par.
//   • El kernel man-down evalúa un conjunto ya acotado por el llamador
//     (scoping por worker/projectId es TS: los strings no cruzan el ABI).
//   • Cualquier entrada no finita es responsabilidad del sanitizador del
//     cliente; el kernel devuelve códigos de estado, nunca trap.

import type { HeartRateSample, HeartRateWindowOptions } from '../services/sensorBus/heartRateWindow';
import type {
  ManDownEvidenceLevel,
  ManDownEvidence,
} from '../services/sensorBus/manDownCorrelation';

/** Severidades del sensorBus, en el orden que el ABI mapea (0/1/2). */
export const SEVERITY_CODES: readonly ['info', 'warning', 'critical'] = [
  'info',
  'warning',
  'critical',
] as const;

export type DecisionKernel = 'heart-rate' | 'man-down';

/** Petición de evaluación de una lectura de corazón contra la ventana previa. */
export interface HeartRateRequest {
  kernel: 'heart-rate';
  window: HeartRateSample[];
  sample: HeartRateSample;
  options: HeartRateWindowOptions;
}

/** Petición de evidencia man-down sobre lecturas ya acotadas por el llamador. */
export interface ManDownRequest {
  kernel: 'man-down';
  /** Lecturas relevantes (el llamador ya filtró worker/proyecto). */
  events: Array<{
    kind: 'fall' | 'inactivity' | 'ble_proximity' | 'battery';
    atMs: number;
    severity: 'info' | 'warning' | 'critical';
  }>;
  nowMs: number;
  /**
   * SOLO para el fallback TypeScript: el scoping por worker/proyecto vive en
   * `evaluateManDownEvidence` y necesita un proyecto no-local. El kernel WASM
   * recibe las lecturas ya acotadas y no usa este campo.
   */
  scope?: { projectId?: string; workerUid?: string };
}

export type DecisionRequest = HeartRateRequest | ManDownRequest;

export interface HeartRateResult {
  kernel: 'heart-rate';
  severity: 'info' | 'warning' | 'critical';
  window: HeartRateSample[];
}

export interface ManDownResult {
  kernel: 'man-down';
  level: ManDownEvidenceLevel;
  reasons: ManDownEvidence['reasons'];
}

export type DecisionResult = HeartRateResult | ManDownResult;

/** Códigos de estado del ABI (espejo de `wasm/decision-core/src/lib.rs`). */
export const OK = 0;
export const INVALID_INPUT = 1;
export const BUFFER_TOO_SMALL = 2;

export interface DecisionErrorResponse {
  type: 'error';
  message: string;
}

export interface DecisionDoneResponse {
  type: 'done';
  result: DecisionResult;
}

export type DecisionResponse = DecisionDoneResponse | DecisionErrorResponse;
