# Engine Router Runbook (`wasm/decision-core` vs TypeScript)

Runbook operacional del router de motor por dispositivo (`src/services/device/engineRouter.ts`) que selecciona entre el cliente dual WASM (`wasm/decision-core`, PR1/PR2) y los kernels TypeScript enviados (`heartRateWindow.ts`, `manDownCorrelation.ts`).

---

## 1. Arquitectura y contraste con patrones previos

- **`forceGraphClient.ts:84-86`** decide por un booleano estático de build (`wasmEnabled`).
- **`slmPreflight.ts:121-131,138`** introduce probes en runtime (`navigator.deviceMemory` fail-soft, `WebAssembly.validate` sobre el header mínimo de 8 bytes y caché de sesión de 5 minutos con `__resetPreflightCacheForTests`).
- **`engineRouter.ts`** combina ambos: exige configuración de release (`VITE_DECISION_WASM_SHA256`, nunca query params) y agrega capability probe, umbral de memoria (`>= 1 GB`, fail-soft si el navegador oculta `deviceMemory`) y un micro-bench de arranque de 1000 invocaciones.

El fallback transparente a TypeScript sigue viviendo dentro de `DecisionDualClient` (`src/workers/decisionWasmClient.ts`); el router **no** lo duplica.

---

## 2. Reglas de selección y códigos `reason`

Evaluación en orden (memoizada 5 minutos por kernel en memoria de sesión):

| Orden | Regla | Condición de fallback a `typescript` | `reason` |
|---|---|---|---|
| 1 | Capability WASM | `typeof WebAssembly === 'undefined'` | `wasm_unavailable` |
| 1b | Validación WASM | `WebAssembly.validate(minimal8Bytes)` falso o lanza | `wasm_unsupported` |
| 2 | Digest de release | `VITE_DECISION_WASM_SHA256` ausente o no es 64 hex minúsculas | `digest_not_configured` |
| 3 | Memoria del dispositivo | `navigator.deviceMemory` reportado `< 1` GB (`null` no bloquea) | `memory_low` |
| 4 | Cores | `navigator.hardwareConcurrency` (informativo, nunca bloquea) | — |
| 5 | Micro-bench arranque | 1000 iteraciones lanzan excepción | `bench_failed` |
| 5b | Micro-bench presupuesto | `ns/llamada > budgetNsPerCall` (default `50_000` ns) | `bench_slow` |
| 8 | Cliente opt-in | `createOptInDecisionClient(digest)` devuelve `undefined` | `optin_unavailable` |
| OK | Elegible | Todas las compuertas superadas | `wasm_ready` (`engineVersion = digest`) |

---

## 3. Sitios cableados (únicos 2 consumidores)

1. **`src/pages/Telemetry.tsx` (BLE `characteristicvaluechanged`, ~línea 236):**
   - Si `decideEngine('heart-rate').engine === 'wasm'`, evalúa vía `client.evaluate({ kernel: 'heart-rate', window, sample, options: DEFAULT_HR_WINDOW_OPTIONS }, { signal })` con un `AbortController` abortado en desconexión BLE y unmount.
   - Si falla o el motor es `typescript`, ejecuta `evaluateHeartRateWindow` sin cambiar la semántica de alertas ni `publishSensorEvent`.
   - Añade `engine`, `reason` y `engineVersion` (si aplica) al `meta` existente de `publishSensorEvent`.
2. **`src/hooks/useManDownDetection.ts` (`setInterval` de inactividad, ~línea 531):**
   - Mantiene TypeScript síncrono como default (0 cambios de timing cuando no hay digest o el router elige TS).
   - Si el router elige `wasm`, pasa las lecturas filtradas por `excludedEvidenceRef` y acotadas por `workerUid`/`projectId` como `kernel: 'man-down'`; ante error cae a `evaluateManDownEvidence`.
   - Conserva intactos `MANDOWN_COUNTDOWN_CRITICAL_S` y `excludedEvidenceRef`; loguea `engine`, `reason` y `engineVersion`.

---

## 4. Shadow mode (medición segura en dispositivo real)

Activar en build con:

```bash
VITE_ENGINE_SHADOW=1
```

Cuando el dispositivo corre en `wasm` y `VITE_ENGINE_SHADOW === '1'`:
- Se ejecuta también el kernel TypeScript sobre la misma entrada.
- Se compara severidad/nivel de forma exacta, `reasons` de forma exacta y floats con tolerancia `<= 1e-5`.
- Si hay divergencia, se emite:
  ```text
  logger.warn('engineRouter: shadow divergence', { kernel, wasm, ts })
  ```
- **Nunca altera la decisión devuelta** al flujo de alertas ni al countdown.

---

## 5. Rollback real

No existe ningún flag `ENABLE_*` ni override por query string. Para desactivar WASM en producción:

1. **Quitar (unset) `VITE_DECISION_WASM_SHA256`** en el pipeline de build y recompilar.
2. Alternativamente, revertir a la revisión previa sin la variable.

Sin `VITE_DECISION_WASM_SHA256`, `decideEngine` devuelve inmediatamente `{ engine: 'typescript', reason: 'digest_not_configured' }` con **0 llamadas** a `createOptInDecisionClient` ni descargas `.wasm`.
