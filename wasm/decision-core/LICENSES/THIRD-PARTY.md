# LICENSES — decision-core

Crate propio de Guardian Praeventio. **Cero dependencias externas** (ver
`Cargo.lock`: solo el paquete `decision_core`).

| Componente | Licencia | Evidencia |
|---|---|---|
| `decision_core` (este crate) | MIT | `Cargo.toml` `license = "MIT"` |
| Dependencias de terceros | — | **ninguna** (`Cargo.toml` sin `[dependencies]`) |

## Por qué no hay `crates/`

`wasm/force-graph-layout/LICENSES/crates/` inventaría los textos de `serde`,
`serde_json`, `itoa`, `memchr`, `proc-macro2`, `quote` porque ese crate los usa.
`decision-core` no usa ninguno: el ABI es binario (arrays tipados sobre
`memory.buffer`) y todo el cálculo es Rust puro de ~120 LOC auditables.

Si en el futuro se agrega una dependencia, este archivo debe registrar su
nombre, versión y licencia (solo MIT / Apache-2.0 / BSD permisivas) y el texto
correspondiente debe aterrizar bajo `LICENSES/crates/<nombre>-<versión>/`.
