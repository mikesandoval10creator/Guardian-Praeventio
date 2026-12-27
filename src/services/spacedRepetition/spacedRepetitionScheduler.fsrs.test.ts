// SPDX-License-Identifier: MIT
// PR F2-8 — Unit tests for FSRS integration in `spacedRepetitionScheduler.ts`.

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_CARD_CENTRALITY,
  createInitialCard,
  epochMsToIso,
  isoToEpochMs,
  reviewCard,
  selectDueCards,
  toLessonQueueItem,
  type LearningCard,
} from './spacedRepetitionScheduler.js';

const BASE_ISO = '2026-12-20T10:00:00.000Z';
const REVIEW_ISO = '2026-12-22T10:00:00.000Z';

describe('spacedRepetitionScheduler — FSRS integration (PR F2-8)', () => {
  it('preserves exact SM-2 ordering and shape for cards without fsrs', () => {
    const older = createInitialCard('c-older', 'w-1', 'altura', '2026-12-18T10:00:00.000Z');
    const newer = createInitialCard('c-newer', 'w-1', 'ruido', '2026-12-20T10:00:00.000Z');
    const future = createInitialCard('c-future', 'w-1', 'silice', '2026-12-25T10:00:00.000Z');

    expect(older.fsrs).toBeUndefined();
    expect(older.centrality).toBeUndefined();

    const due = selectDueCards([newer, future, older], REVIEW_ISO);
    expect(due.map((c) => c.id)).toEqual(['c-older', 'c-newer']);
  });

  it('prioritizes due FSRS cards by highest ZK centrality first (via chooseNextLesson)', () => {
    // leafDue venció antes (18 dic), pero hubDue tiene mayor centralidad ZK (8 > 1) -> va primero.
    const leafDue = createInitialCard('card-leaf', 'w-1', 'ruido', '2026-12-18T10:00:00.000Z', {
      enableFsrs: true,
      centrality: 1,
    });
    const hubDue = createInitialCard('card-hub', 'w-1', 'caida altura', '2026-12-20T10:00:00.000Z', {
      enableFsrs: true,
      centrality: 8,
    });
    const futureFsrs = createInitialCard('card-future', 'w-1', 'loto', '2026-12-25T10:00:00.000Z', {
      enableFsrs: true,
      centrality: 10,
    });

    const due = selectDueCards([leafDue, futureFsrs, hubDue], REVIEW_ISO);
    expect(due.map((c) => c.id)).toEqual(['card-hub', 'card-leaf']);
  });

  it('supports centralityByCardId override and keeps non-FSRS SM-2 cards after FSRS hubs', () => {
    const sm2Card = createInitialCard('card-sm2', 'w-1', 'epp', '2026-12-18T10:00:00.000Z');
    const fsrsLow = createInitialCard('card-fsrs-low', 'w-1', 'ruido', '2026-12-19T10:00:00.000Z', {
      enableFsrs: true,
    });
    const fsrsHigh = createInitialCard('card-fsrs-high', 'w-1', 'altura', '2026-12-20T10:00:00.000Z', {
      enableFsrs: true,
    });

    const centralityMap = new Map<string, number>([
      ['card-fsrs-low', 2],
      ['card-fsrs-high', 9],
    ]);

    const due = selectDueCards([sm2Card, fsrsLow, fsrsHigh], REVIEW_ISO, {
      centralityByCardId: centralityMap,
    });
    expect(due.map((c) => c.id)).toEqual(['card-fsrs-high', 'card-fsrs-low', 'card-sm2']);
  });

  it('updates both SM-2 and FSRS states when reviewCard runs on an FSRS-enabled card', () => {
    const initial = createInitialCard('card-1', 'w-1', 'altura', BASE_ISO, {
      enableFsrs: true,
      centrality: 5,
    });
    expect(initial.fsrs).toEqual({
      difficulty: 5,
      stability: 0,
      due: isoToEpochMs(BASE_ISO),
      lastReviewedAt: isoToEpochMs(BASE_ISO),
      reviews: 0,
    });

    const reviewed = reviewCard(initial, 4, REVIEW_ISO);
    expect(reviewed.reviewCount).toBe(1);
    expect(reviewed.lastQuality).toBe(4);
    expect(reviewed.intervalDays).toBe(1);

    expect(reviewed.fsrs).toBeDefined();
    expect(reviewed.fsrs?.reviews).toBe(1);
    expect(reviewed.fsrs?.stability).toBe(1.0);
    expect(reviewed.fsrs?.lastReviewedAt).toBe(isoToEpochMs(REVIEW_ISO));
    expect(reviewed.fsrs?.due).toBe(isoToEpochMs(REVIEW_ISO) + 86_400_000);
  });

  it('keeps ISO-8601 <-> ms epoch conversion lossless on round-trip and projects LessonQueueItem', () => {
    const ms = isoToEpochMs(BASE_ISO);
    expect(epochMsToIso(ms)).toBe(BASE_ISO);

    const card: LearningCard = createInitialCard('card-rt', 'w-1', 'silice', BASE_ISO, {
      enableFsrs: true,
    });
    const item = toLessonQueueItem(card);
    expect(item).toEqual({
      lessonId: 'card-rt',
      due: ms,
      centrality: DEFAULT_CARD_CENTRALITY,
      lastReviewedAt: ms,
      stability: 0,
    });
    expect(epochMsToIso(item.due)).toBe(BASE_ISO);
    expect(epochMsToIso(item.lastReviewedAt)).toBe(BASE_ISO);
  });
});
