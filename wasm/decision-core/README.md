# decision-core — kernels de decisión deterministas (Rust → WASM)

Implementación de **referencia** en Rust de dos kernels de decisión de
seguridad que ya existen en TypeScript y que hoy son la ruta que se envía a
producción:

| Módulo Rust | Paridad TypeScript (la ruta vigente) |
|---|---|
| `src/heart_rate.rs` | `src/services/sensorBus/heartRateWindow.ts:62-93` |
| `src/mandown.rs` | `src/services/sensorBus/manDownCorrelation.ts:149-199` |

**Este crate NO está activado en el producto.** No hay ningún `import` de su
ABI en `src/`. El fallback verificado es el TypeScript, que no cambia.

## Por qué existe

1. **Referencia ejecutable**: una segunda implementación de los mismos kernels
   permite que la paridad numérica sea un contrato (`scripts/__tests__/decision-wasm-parity.test.cjs`),
   no una promesa.
2. **Medición en dispositivo real** (PR3 posterior): el router de motor podrá
   comparar wasm contra TS y decidir por dispositivo, con TS siempre como
   fallback.
3. **Techo de memoria duro**: el kernel TS de heart-rate es ilimitado — medido:
   a 100 Hz la ventana de 60 s llega a 6 000 lecturas. El ABI fija 2 MiB de
   memoria con tope de almacenamiento `MAX_HR_WINDOW = 1024` (la severidad se
   calcula sobre el conjunto completo, nunca sobre el recorte).

## Contrato ABI

- Binario puro: **sin JSON ni strings**; arrays tipados paralelos sobre `memory.buffer`.
- Todo export es **fail-closed**: puntero null, `len` fuera de rango, escalares
  no finitos o `window_ms <= 0` devuelven `1 INVALID_INPUT`; una salida más
  chica que la ventana devuelve `2 BUFFER_TOO_SMALL`; nunca `unreachable`.
- Códigos: `0 OK · 1 INVALID_INPUT · 2 BUFFER_TOO_SMALL`.
- Severidades: `0 info · 1 warning · 2 critical` (las de `SensorSeverity`).
- Niveles man-down: `0 none · 1 suspect · 2 critical`; razones como bits
  (`1 impact · 2 immobility · 4 ble · 8 battery`).

## Compilar y verificar

```sh
npm run decision-wasm:build   # compila (--locked --offline) y versiona por sha256
npm run decision-wasm:build -- --clean   # verificación de determinismo
DECISION_WASM_REQUIRED=1 npm run test:decision-wasm
```

El artefacto va a `dist/decision-core-<sha256>.wasm` (gitignored) junto con
`build-report.json` (`activatedInProduct: false`).

## Determinismo

Toolchain fijado en `rust-toolchain.toml` (`channel = "1.99.1"`,
`targets = ["wasm32-unknown-unknown"]`), `Cargo.lock` commiteado, **0
dependencias** (el lock contiene solo el crate), compilación `--locked --offline`.
Mismo compilador + mismo fuente → mismo sha256.
