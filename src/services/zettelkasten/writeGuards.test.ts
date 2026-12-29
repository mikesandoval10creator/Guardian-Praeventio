import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEDUPE_WINDOW_MS,
  MAX_CHAIN_DEPTH,
  MAX_EDGES_PER_EMISSION,
  buildDeterministicDedupeKey,
  capEdgesPerEmission,
  checkChainDepthGuard,
  nextChainDepth,
  readChainDepth,
} from './writeGuards';

describe('writeGuards (PR 7-A)', () => {
  it('expone las constantes de guarda esperadas', () => {
    expect(MAX_CHAIN_DEPTH).toBe(3);
    expect(MAX_EDGES_PER_EMISSION).toBe(50);
    expect(DEFAULT_DEDUPE_WINDOW_MS).toBe(300_000);
  });

  it('readChainDepth y nextChainDepth sanitizan valores ausentes o inválidos', () => {
    expect(readChainDepth(undefined)).toBe(0);
    expect(readChainDepth(null)).toBe(0);
    expect(readChainDepth({})).toBe(0);
    expect(readChainDepth({ causationDepth: -2 })).toBe(0);
    expect(readChainDepth({ causationDepth: Number.NaN })).toBe(0);
    expect(readChainDepth({ causationDepth: Number.POSITIVE_INFINITY })).toBe(0);
    expect(readChainDepth({ causationDepth: '3' })).toBe(0);
    expect(readChainDepth({ causationDepth: 2.9 })).toBe(2);
    expect(nextChainDepth({ causationDepth: 2 })).toBe(3);
  });

  it('checkChainDepthGuard permite hasta MAX_CHAIN_DEPTH (3) y bloquea desde 4', () => {
    expect(checkChainDepthGuard({})).toEqual({ allowed: true, depth: 0, maxDepth: 3 });
    expect(checkChainDepthGuard({ causationDepth: 3 })).toEqual({
      allowed: true,
      depth: 3,
      maxDepth: 3,
    });
    expect(checkChainDepthGuard({ causationDepth: 4 })).toEqual({
      allowed: false,
      depth: 4,
      maxDepth: 3,
    });
  });

  it('buildDeterministicDedupeKey colapsa dentro del mismo bucket y cambia en el siguiente', () => {
    const base = {
      projectId: 'p1',
      type: 'climate-risk',
      entityKey: 'site-A',
      windowMs: 60_000,
    };
    const k1 = buildDeterministicDedupeKey({ ...base, nowMs: 120_000 });
    const k2 = buildDeterministicDedupeKey({ ...base, nowMs: 179_999 });
    const k3 = buildDeterministicDedupeKey({ ...base, nowMs: 180_000 });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    // windowMs inválido cae al default de 5 min sin NaN
    expect(
      buildDeterministicDedupeKey({ ...base, windowMs: 0, nowMs: 0 }),
    ).toBe('p1|climate-risk|site-A|w0');
  });

  it('capEdgesPerEmission acota al límite y reporta droppedCount', () => {
    const list = ['a', 'b', 'c', 'd'];
    expect(capEdgesPerEmission(list, 10)).toEqual({
      edges: ['a', 'b', 'c', 'd'],
      capped: false,
      droppedCount: 0,
    });
    expect(capEdgesPerEmission(list, 2)).toEqual({
      edges: ['a', 'b'],
      capped: true,
      droppedCount: 2,
    });
    expect(capEdgesPerEmission(list, -1)).toEqual({
      edges: [],
      capped: true,
      droppedCount: 4,
    });
  });
});
