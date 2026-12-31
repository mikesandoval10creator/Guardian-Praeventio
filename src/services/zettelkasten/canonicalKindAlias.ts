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
  // PR F8-2 (Ola 4) — 15 legacy Bernoulli generator IDs -> canonical `*-alert` IDs.
  'hidrante-pressure': 'hydrant-alert',
  'misting-suppression': 'misting-alert',
  'scaffold-uplift': 'uplift-alert',
  'confined-space-vent': 'hvac-alert',
  'gas-leak-anomaly': 'gasleak-alert',
  'mining-extraction': 'mineventuri-alert',
  'hazmat-pipe': 'hazmatpipe-alert',
  'structural-wind': 'windload-alert',
  'respirator-fatigue': 'respirator-alert',
  'pulmonary-altitude': 'altitude-resp-alert',
  'micro-wind-energy': 'microwind-alert',
  'slope-stability': 'soilflow-alert',
  'slam-mesh': 'slamflow-alert',
  'dike-hydrostatic': 'damflow-alert',
  'gas-dispersion': 'plumeflow-alert',
  // Limpieza paralela — homologa el duplicado semántico sin borrar nodos del catálogo.
  'comite-paritario-acta': 'acta-cphs',
};

export function resolveCanonicalKind(rawType: string): string {
  return Object.hasOwn(CANONICAL_KIND_ALIASES, rawType)
    ? CANONICAL_KIND_ALIASES[rawType]
    : rawType;
}

/**
 * PR F7-4 — resuelve el canonicalKind efectivo de un nodo para filtros UI.
 * Conserva fallback a `flowStage` para documentos EPP históricos anteriores
 * a PR 7-B (que se materializaron con `canonicalKind: 'safety-learning'` y la
 * etapa real en `metadata.flowStage`).
 */
export function resolveEffectiveCanonicalKind(
  canonicalKind: unknown,
  flowStage?: unknown,
): string | null {
  const kind = typeof canonicalKind === 'string' ? canonicalKind.trim() : '';
  const stage = typeof flowStage === 'string' ? flowStage.trim() : '';
  if (kind === 'safety-learning' && stage.length > 0) {
    return stage;
  }
  if (kind.length > 0) return kind;
  if (stage.length > 0) return stage;
  return null;
}
