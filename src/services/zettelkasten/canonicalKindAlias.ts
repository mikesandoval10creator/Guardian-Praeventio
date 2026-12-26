// SPDX-License-Identifier: MIT
// Leaf module (0 imports) for canonicalKind alias resolution.

/**
 * PR v5 — homologaciones tipo emitido -> id canonico del catalogo.
 * Modulo HOJA (cero imports) para que services/migration/registry.ts (que corre en el
 * cliente) lo use sin arrastrar el materializer ni los 8 registries al bundle.
 *
 * `Object.hasOwn`: un tipo como 'toString' NO debe devolver una funcion de
 * Object.prototype como si fuera un id del catalogo.
 */
export const CANONICAL_KIND_ALIASES: Readonly<Record<string, string>> = {
  'investigation-opened': 'incident-investigation-opened',
  'lesson-published': 'lessons-learned-published',
};

export function resolveCanonicalKind(rawType: string): string {
  return Object.hasOwn(CANONICAL_KIND_ALIASES, rawType)
    ? CANONICAL_KIND_ALIASES[rawType]
    : rawType;
}
