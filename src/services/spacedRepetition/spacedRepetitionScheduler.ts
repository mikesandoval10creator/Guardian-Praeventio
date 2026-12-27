// Praeventio Guard — Sprint K: Aprendizaje post-capacitación + Repetición Espaciada.
//
// Cierra: Documento usuario "§85-89"
//
// Después de un curso de seguridad, programar repasos espaciados para
// asegurar retención (algoritmo SM-2 simplificado):
//   - Día 1: repaso corto
//   - Día 7: repaso medio
//   - Día 30: evaluación
//   - Día 90: refresh
//
// Si el trabajador falla en evaluación, el intervalo se acorta. Si
// responde correctamente, se alarga.
//
// PR F2-8: conecta `fsrs.ts` (`initFsrsState`, `reviewFsrs`, `chooseNextLesson`)
// de forma retrocompatible mediante campos opcionales (`fsrs?: FsrsState`,
// `centrality?: number`). Las tarjetas SM-2 sin `fsrs` conservan exactamente
// el mismo comportamiento. Las tarjetas con `fsrs` priorizan vencidas por
// centralidad de grafo (`chooseNextLesson`) y mantienen conversión explícita
// entre ISO-8601 (`LearningCard`) y ms epoch (`FsrsState`).
//
// Determinístico. Sin LLM.

import {
  chooseNextLesson,
  initFsrsState,
  reviewFsrs,
  type FsrsState,
  type LessonQueueItem,
} from '../zettelkasten/fsrs.js';

export type { FsrsState, LessonQueueItem };

/**
 * Centralidad por defecto cuando una tarjeta con FSRS no trae grado ZK explícito.
 * Documentado en 0 para que cualquier hub del grafo (`centrality > 0`) lo supere.
 */
export const DEFAULT_CARD_CENTRALITY = 0;

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

export interface LearningCard {
  id: string;
  workerUid: string;
  /** Tema (ej: "altura R1", "químicos básico"). */
  topic: string;
  /** ISO-8601 del primer aprendizaje. */
  initiallyLearnedAt: string;
  /** Veces que se ha repasado. */
  reviewCount: number;
  /** Ease factor SM-2 (1.3 mínimo). */
  easeFactor: number;
  /** Días hasta el próximo repaso. */
  intervalDays: number;
  /** ISO-8601 del próximo repaso programado. */
  nextReviewAt: string;
  /** Última calificación 0-5. */
  lastQuality?: number;
  /**
   * Estado FSRS opcional (unidades en ms epoch: `due`, `lastReviewedAt`).
   * Si está ausente, la tarjeta opera en modo SM-2 puro (100% retrocompatible).
   */
  fsrs?: FsrsState;
  /**
   * Centralidad ZK opcional del nodo asociado a esta tarjeta.
   * Usada por `chooseNextLesson` para priorizar hubs vencidos primero.
   */
  centrality?: number;
}

export interface CreateInitialCardOptions {
  /** Si es true, inicializa `fsrs` con `initFsrsState(Date.parse(initiallyLearnedAt))`. */
  enableFsrs?: boolean;
  /** Centralidad ZK opcional del nodo asociado. */
  centrality?: number;
}

export interface SelectDueCardsOptions {
  /** Mapa opcional `cardId -> degree` para inyectar centralidad ZK en tiempo de selección. */
  centralityByCardId?: ReadonlyMap<string, number>;
}

// ────────────────────────────────────────────────────────────────────────
// ISO-8601 <-> ms epoch helpers (FSRS uses ms epoch; LearningCard uses ISO)
// ────────────────────────────────────────────────────────────────────────

/** Convierte una fecha ISO-8601 a ms epoch sin mezclar unidades. */
export function isoToEpochMs(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`spacedRepetition: invalid ISO timestamp "${iso}"`);
  }
  return ms;
}

/** Convierte un timestamp en ms epoch a cadena ISO-8601 canónica. */
export function epochMsToIso(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new Error(`spacedRepetition: invalid epoch ms "${ms}"`);
  }
  return new Date(ms).toISOString();
}

/** Proyecta una `LearningCard` al formato `LessonQueueItem` consumido por `fsrs.chooseNextLesson`. */
export function toLessonQueueItem(
  card: LearningCard,
  centralityOverride?: number,
): LessonQueueItem {
  const rawCentrality = centralityOverride ?? card.centrality ?? DEFAULT_CARD_CENTRALITY;
  const centrality = Number.isFinite(rawCentrality) ? rawCentrality : DEFAULT_CARD_CENTRALITY;

  if (card.fsrs) {
    return {
      lessonId: card.id,
      due: card.fsrs.due,
      centrality,
      lastReviewedAt: card.fsrs.lastReviewedAt,
      stability: card.fsrs.stability,
    };
  }

  return {
    lessonId: card.id,
    due: Date.parse(card.nextReviewAt),
    centrality,
    lastReviewedAt: Date.parse(card.initiallyLearnedAt),
    stability: card.intervalDays,
  };
}

// ────────────────────────────────────────────────────────────────────────
// SM-2 (+ optional FSRS) scheduling
// ────────────────────────────────────────────────────────────────────────

/**
 * Algoritmo SM-2 (SuperMemo-2) adaptado:
 *   - quality 0-2 → fallo: intervalo vuelve a 1 día
 *   - quality 3+ → éxito: intervalo *= easeFactor
 *   - easeFactor: ajustado por (0.1 - (5-quality)*(0.08 + (5-quality)*0.02))
 *
 * Si la tarjeta incluye estado `fsrs`, actualiza ambos estados de forma
 * sincronizada convirtiendo `nowIso` a ms epoch para `reviewFsrs`.
 */
export function reviewCard(card: LearningCard, quality: 0 | 1 | 2 | 3 | 4 | 5, nowIso: string): LearningCard {
  let newEaseFactor = card.easeFactor + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02));
  if (newEaseFactor < 1.3) newEaseFactor = 1.3;

  let newInterval: number;
  if (quality < 3) {
    // Fallo: reiniciar
    newInterval = 1;
  } else {
    if (card.reviewCount === 0) newInterval = 1;
    else if (card.reviewCount === 1) newInterval = 6;
    else newInterval = Math.round(card.intervalDays * newEaseFactor);
  }

  const nowMs = Date.parse(nowIso);
  const nextFsrs = card.fsrs ? reviewFsrs(card.fsrs, quality, nowMs) : undefined;

  return {
    ...card,
    reviewCount: card.reviewCount + 1,
    easeFactor: Math.round(newEaseFactor * 100) / 100,
    intervalDays: newInterval,
    nextReviewAt: new Date(nowMs + newInterval * 86_400_000).toISOString(),
    lastQuality: quality,
    ...(nextFsrs ? { fsrs: nextFsrs } : {}),
  };
}

export function createInitialCard(
  cardId: string,
  workerUid: string,
  topic: string,
  initiallyLearnedAt: string,
  options: CreateInitialCardOptions = {},
): LearningCard {
  const learnedAtMs = Date.parse(initiallyLearnedAt);
  const fsrs = options.enableFsrs ? initFsrsState(learnedAtMs) : undefined;
  const centrality =
    typeof options.centrality === 'number' && Number.isFinite(options.centrality)
      ? options.centrality
      : undefined;

  return {
    id: cardId,
    workerUid,
    topic,
    initiallyLearnedAt,
    reviewCount: 0,
    easeFactor: 2.5,
    intervalDays: 1,
    nextReviewAt: new Date(learnedAtMs + 86_400_000).toISOString(),
    ...(fsrs ? { fsrs } : {}),
    ...(centrality !== undefined ? { centrality } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Due cards selector
// ────────────────────────────────────────────────────────────────────────

export function selectDueCards(
  cards: LearningCard[],
  nowIso: string,
  options: SelectDueCardsOptions = {},
): LearningCard[] {
  const nowMs = Date.parse(nowIso);
  const hasFsrsCards = cards.some((c) => c.fsrs !== undefined);

  // Retrocompatibilidad estricta: sin tarjetas FSRS, orden SM-2 puro por fecha.
  if (!hasFsrsCards) {
    return cards
      .filter((c) => Date.parse(c.nextReviewAt) <= nowMs)
      .sort((a, b) => Date.parse(a.nextReviewAt) - Date.parse(b.nextReviewAt));
  }

  const fsrsCandidates: LearningCard[] = [];
  const sm2Due: LearningCard[] = [];

  for (const card of cards) {
    if (card.fsrs !== undefined) {
      if (card.fsrs.due <= nowMs) {
        fsrsCandidates.push(card);
      }
    } else if (Date.parse(card.nextReviewAt) <= nowMs) {
      sm2Due.push(card);
    }
  }

  // Priorizar tarjetas FSRS vencidas delegando la selección en `chooseNextLesson`
  // (mayor centralidad ZK primero, desempate por `due` más cercano).
  const orderedFsrs: LearningCard[] = [];
  const remaining = new Map<string, LearningCard>();
  const remainingQueue: LessonQueueItem[] = [];

  for (const card of fsrsCandidates) {
    if (remaining.has(card.id)) continue;
    remaining.set(card.id, card);
    const centralityOverride = options.centralityByCardId?.get(card.id);
    remainingQueue.push(toLessonQueueItem(card, centralityOverride));
  }

  let pool = remainingQueue;
  while (pool.length > 0) {
    const next = chooseNextLesson(pool, nowMs);
    if (!next) break;
    const pickedCard = remaining.get(next.lessonId);
    if (pickedCard) {
      orderedFsrs.push(pickedCard);
      remaining.delete(next.lessonId);
    }
    pool = pool.filter((item) => item.lessonId !== next.lessonId);
  }

  sm2Due.sort((a, b) => Date.parse(a.nextReviewAt) - Date.parse(b.nextReviewAt));

  return [...orderedFsrs, ...sm2Due];
}

// ────────────────────────────────────────────────────────────────────────
// Worker retention report
// ────────────────────────────────────────────────────────────────────────

export interface RetentionReport {
  workerUid: string;
  totalCards: number;
  /** % de cards en intervalo > 30d (consolidadas). */
  consolidatedPercent: number;
  /** Topics con mayor riesgo de olvido (intervalo <= 7d). */
  weakTopics: string[];
  /** Días promedio entre repasos. */
  averageIntervalDays: number;
}

export function buildRetentionReport(cards: LearningCard[], workerUid: string): RetentionReport {
  const own = cards.filter((c) => c.workerUid === workerUid);
  if (own.length === 0) {
    return {
      workerUid,
      totalCards: 0,
      consolidatedPercent: 0,
      weakTopics: [],
      averageIntervalDays: 0,
    };
  }
  const consolidated = own.filter((c) => c.intervalDays > 30);
  const weak = own.filter((c) => c.intervalDays <= 7);
  const avg = Math.round(own.reduce((s, c) => s + c.intervalDays, 0) / own.length);
  return {
    workerUid,
    totalCards: own.length,
    consolidatedPercent: Math.round((consolidated.length / own.length) * 100),
    weakTopics: [...new Set(weak.map((c) => c.topic))],
    averageIntervalDays: avg,
  };
}
