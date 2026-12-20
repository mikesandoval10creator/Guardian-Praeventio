# Runbook — Engine Router (`wasm/decision-core` vs TypeScript)

## Propósito

`src/services/device/engineRouter.ts` decide, por dispositivo y por kernel (`heart-rate` | `man-down`), si la evaluación corre en el worker Rust/WASM (`src/workers/decisionWasmClient.ts`) o en el motor TypeScript de referencia (`heartRateWindow.ts`, `manDownCorrelation.ts`).

Combina dos patrones ya validados en el repo:
- **Opt-in de release por digest** (`forceGraphClient.ts:84-86`, `decisionWasmOptIn.ts:5`): sin `VITE_DECISION_WASM_SHA256` (64 hex minúsculas) no se intenta cargar ningún `.wasm`. Nunca se selecciona un artefacto por query param.
- **Preflight de capacidad fail-soft + caché de 5 min** (`slmPreflight.ts:92,121-131,138,284`): `navigator.deviceMemory` ausente no bloquea; la validación `WebAssembly.validate` es síncrona y sin Worker.

El fallback ante errores de worker/SRI/deadline **no** se duplica aquí: sigue viviendo en `DecisionDualClient`.

---

## Reglas de decisión (en orden)

| # | Chequeo | Condición de fallback a `typescript` | `reason` |
|---|---|---|---|
| 1 | Capability | `typeof WebAssembly === 'undefined'` | `wasm_unavailable` |
| 1b | Capability | `WebAssembly.validate(minimalWasm)` falso o lanza | `wasm_unsupported` |
| 2 | Digest | `VITE_DECISION_WASM_SHA256` ausente o distinto de 64 hex minúsculas | `digest_not_configured` |
| 3 | Memoria | `navigator.deviceMemory !== null && < 1` GB (`null` / `< 0.5` no bloquea) | `memory_low` |
| 4 | Cores | `navigator.hardwareConcurrency` (solo informativo, no bloquea) | — |
| 5 | Micro-bench | 1000 iteraciones de arranque lanzan excepción | `bench_failed` |
| 5b | Micro-bench | `ns/llamada > budgetNsPerCall` (default `50_000` ns) | `bench_slow` |
| 6 | Cliente opt-in | `createOptInDecisionClient(digest)` devuelve `undefined` | `optin_unavailable` |
| 7 | Selección | Todo OK (memoizado 5 min por sesión y kernel) | `wasm_selected` |

---

## Sitios cableados

1. **`src/pages/Telemetry.tsx`** (lecturas BLE `characteristicvaluechanged`):
   - Consulta `decideEngine('heart-rate')`.
   - Publica en `sensorBus` con `meta.engine`, `meta.reason` y `meta.engineVersion` (cuando es `wasm`), preservando `source`, `sustained` y `windowMs`.
   - Usa un `AbortController` abortado en desconexión GATT y en unmount.
2. **`src/hooks/useManDownDetection.ts`** (correlación post-inactividad):
   - Mantiene TypeScript como ruta default síncrona.
   - Si el router elige `wasm`, pasa las lecturas filtradas por `excludedEvidenceRef` y acotadas por `(workerUid, projectId)` al cliente dual con fallback transparente a `evaluateManDownEvidence`.
   - No modifica `MANDOWN_COUNTDOWN_CRITICAL_S` ni `excludedEvidenceRef`.
   - Registra `engine` y `reason` en `logger`.

---

## Shadow mode (medición segura en dispositivos reales)

Configurar en build:

```bash
VITE_ENGINE_SHADOW=1
```

Cuando `engine === 'wasm'` y `VITE_ENGINE_SHADOW === '1'`:
- Corre **ambos** motores (WASM y TypeScript).
- Compara severidad/nivel de forma exacta y floats dentro de `1e-5`.
- Si detecta divergencia, registra:
  ```
  logger.warn('engineRouter: shadow divergence', { kernel, wasm, ts })
  ```
- **Nunca altera la decisión devuelta.**

---

## Rollback real

No existe ningún flag `ENABLE_*` ni override por query string.

Para desactivar WASM y volver al 100% TypeScript en producción:
1. Quitar/dejar vacío `VITE_DECISION_WASM_SHA256` en el entorno de build.
2. Recompilar y desplegar (o volver a la revisión anterior sin `VITE_DECISION_WASM_SHA256`).

Con `VITE_DECISION_WASM_SHA256` vacío, `decideEngine` retorna inmediatamente `{ engine: 'typescript', reason: 'digest_not_configured' }` con **0 llamadas** a `fetch` o `Worker`.
