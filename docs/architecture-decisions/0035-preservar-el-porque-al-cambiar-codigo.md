# ADR 0035 — Todo cambio preserva lo que existe y su porqué documentado

- Status: Accepted
- Date: 2026-12-22
- Deciders: Daniel Sandoval
- Related: ADR-0024, ADR-0034, `scripts/check-convention-guard.cjs`, `scripts/convention-guard-baseline.json`

## Context

El 2026-12-22, trece PRs de deuda técnica se mergearon en un día (+5.885/−1.670).
Uno de ellos, el PR #2199 (ticket `3cdaa66d-73fe-813d-acc0-c492f677ee16`,
auto-expiración de work permits), traía el fix correcto pero **reescribió el
archivo completo** `src/server/routes/maintenance.ts`: de 336 comentarios
quedaron 40. El diff era +57/−306.

Lo que se perdió no era decoración:

- Seis notas `Vidas dependen` — las que explican que si la escalación de un
  trabajador solo o caído falla, alguien puede morir. Son la razón por la que
  esos handlers no se tocan a la ligera.
- La nota del convention guard: «`nearestDeaForProject` vive en el service para
  que sea testeable Y el constructor `DeaAdapter` no quede dentro del route file
  — el heurístico del guard marca un Adapter en un route como mutating route».
- La nota del límite de paginación 500 de Firestore (PR #482 codex P1): «500 es
  un límite seguro por llamada; deployments con más de 500 proyectos requieren
  paginación con cursor, no un hard cap».

Ninguna de esas notas estaba cubierta por un test. Todas se perdieron en un
commit que pasó CI verde, 66/66 tests, typecheck 0 y eslint 0. **El verde no
detecta conocimiento perdido.**

Y el daño tiene una segunda cara: un archivo sin su "por qué" no se puede
auditar bien después. Cuando dentro de seis meses alguien quiera decidir si
avanza o retrocede en ese handler, ya no está la información para saberlo.

## Decisión

**Todo cambio preserva lo que ya existe y su porqué; se agrega o se mejora, no
se reemplaza por reescritura.** Cuando el código cambia de forma, el comentario
que explicaba el porqué se reescribe para el código nuevo — no se elimina.

Reglas operativas:

1. **Un PR de deuda técnica toca lo que el ticket pide, y nada más.** Reescribir
   un archivo entero para aplicar un fix de ~50 líneas es un defecto de forma,
   aunque el resultado compile y los tests pasen.
2. **Los comentarios que explican una decisión son parte del contrato del
   archivo.** Perderlos es una regresión, no una limpieza. Un diff que baja el
   conteo de comentarios en un archivo que el ticket no pedía reescribir necesita
   una justificación explícita en el body del PR.
3. **El porqué se guarda donde se lee y donde se audita**: inline cuando la
   razón es local (por qué este límite, por qué este orden), y en un ADR cuando
   la razón cruza archivos o cambia el modelo (por qué este camino y no el otro,
   qué se descartó y por qué).
4. **Cuando un PR hay que reemplazarlo, se lo reemplaza de frente**: nueva rama
   partida de `main`, el fix aplicado encima, y el PR nuevo cita al viejo
   nombrando qué le faltaba. No se "arregla" con un commit encima si el diff
   original enterró el conocimiento — el historial queda más limpio y el archivo
   queda completo.
5. **El ratchet protege la parte mecánica.** `scripts/check-convention-guard.cjs`
   y su baseline ya obligan a que toda escritura tenga su audit. Lo que el guard
   no ve (el porqué en prosa) lo protege esta regla y la revisión: cuando un
   archivo de rutas pierde comentarios, el revisor lo dice antes de mergear.

## Opciones consideradas

### A — Aceptar #2199 tal cual (el fix es correcto, el daño es documental)

Rejected. El argumento "es solo cosmético" no se sostiene: las notas borradas
describen invariantes de seguridad de vida y de capacidad (paginación). Un
archivo que ya no las tiene se vuelve más difícil de auditar, que es exactamente
la deuda que este loop está intentando reducir.

### B — Añadir un gate que cuente comentarios por archivo

Rejected como gate bloqueante. Un umbral numérico castigaría limpiezas legítimas (borrar un comentario
obsoleto es bueno) y no distinguiría "se fue el porqué" de "se fue el ruido".
El ratchet ya existe para lo mecánico; lo de la prosa lo cubre la revisión.
Probable mejora futura: reportar el delta de comentarios en el body del PR, no
bloquear por él.

### C — Preservar y aplicar el fix encima (elegida)

El PR #2200 aplica solo el fix sobre `main`. Resultado: **+197/−1**, donde la
única línea "borrada" es la extracción de `collectionPath` a variable. Los
comentarios suben de 336 a **345**; las 6 notas `Vidas dependen` quedan en pie.

## Consecuencias

- La deuda técnica del ticket se cierra (auditoría con actor de sistema y
  notificación in-app) **sin** incurrir en deuda nueva (pérdida de invariantes
  documentados). Eso es lo que significa "todo cambio prevalece lo que ya existe".
- El patrón se vuelve repetible: antes de mergear, comparar la suma de
  comentarios del archivo contra `main`. Si bajó y el ticket no lo pedía, se
  pregunta.
- El mismo criterio aplica a los prompts que se le pasan a Gemini: la cláusula
  «no toques X» cubre tanto el código como el porqué.
- Queda pendiente (futuro, no ahora): un script que reporte, por PR, el delta de
  comentarios por archivo tocado, para que el revisor lo vea sin tener que
  buscarlo.

## La regla en una frase

> La vaca no puede olvidarse de que fue ternero: el código que hoy funciona se
> apoya en decisiones que alguien documentó. El diff que lo mejora tiene que
> llevarse el código nuevo **con** su porqué, no en lugar del porqué anterior.
