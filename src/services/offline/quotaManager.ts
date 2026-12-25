// Praeventio Guard — Offline Storage Quota Manager (Audit-2026-12-15 P1).
//
// Centralizes IndexedDB `QuotaExceededError` detection, priority-based eviction
// of expendable stores (starting with multi-hundred-MB SLM model blobs), and
// observable quota-pressure state for UI alerts.
//
// Invariant: stores in `NEVER_EVICT` (SOS, incidents, emergency delivery,
// audit trail, encrypted SLM query queue, mesh keys, device KEK) are NEVER
// purged — even if misconfigured into `EVICTION_ORDER`.

import { openDB } from 'idb';
import { logger } from '../../utils/logger';

export type QuotaTier = 'vital' | 'normal' | 'disposable';

export class StorageQuotaError extends Error {
  readonly tier: QuotaTier;
  readonly storageKey: string;

  constructor(
    message: string,
    opts: { tier: QuotaTier; storageKey: string },
  ) {
    super(message);
    this.name = 'StorageQuotaError';
    this.tier = opts.tier;
    this.storageKey = opts.storageKey;
  }
}

export interface EvictionTarget {
  key: string;
  tier: QuotaTier;
  order: number;
}

/**
 * Expendable IndexedDB stores eligible for eviction, ordered by ascending
 * `order` (0 = evicted first).
 */
export const EVICTION_ORDER: ReadonlyArray<EvictionTarget> = [
  // order 0 = SLM model blobs (hundreds of MB to ~2 GB, re-downloadable).
  { key: 'praeventio-slm/models', tier: 'disposable', order: 0 },
  // order 1 = telemetry queue (already bounded to 1000 entries).
  { key: 'praeventio-analytics-queue', tier: 'disposable', order: 1 },
  // order 2 = encrypted KV cache (not the offline query queue).
  { key: 'praeventio-encrypted-kv', tier: 'disposable', order: 2 },
  // order 3 = pending inspection photos (MB; re-capturable if storage is full).
  { key: 'praeventio-inspections/pending_observation_photos', tier: 'normal', order: 3 },
];

/**
 * Explicit veto set: safety-critical outboxes, encrypted user evidence, and
 * cryptographic keys that MUST NEVER be evicted under any circumstance.
 */
export const NEVER_EVICT: ReadonlySet<string> = new Set([
  'praeventio:incident-outbox:v1',
  'praeventio:sos-outbox:v1',
  'praeventio:emergency-delivery-outbox:v1',
  'praeventio:audit-outbox:v1',
  'praeventio-slm/offline_sessions',
  'praeventio-mesh-keys',
  'praeventio-device-kek',
]);

/**
 * Cross-browser duck-typing check for IndexedDB / Web Storage quota errors.
 * Never throws on arbitrary inputs (`null`, primitives, plain errors).
 */
export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  if (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED'
  ) {
    return true;
  }
  if (candidate.code === 22 || candidate.code === 1014) {
    return true;
  }
  return false;
}

// ────────────────────────────────────────────────────────────────────────
// Observable quota-pressure state for UI alerts
// ────────────────────────────────────────────────────────────────────────

export interface QuotaPressureState {
  saturated: boolean;
  lastKey?: string;
  lastTier?: QuotaTier;
  updatedAt?: number;
}

type QuotaPressureListener = (state: QuotaPressureState) => void;

let pressureState: QuotaPressureState = { saturated: false };
const pressureListeners = new Set<QuotaPressureListener>();

function emitPressure(next: QuotaPressureState): void {
  pressureState = next;
  for (const listener of pressureListeners) {
    try {
      listener(pressureState);
    } catch {
      // UI listener errors must never break storage operations.
    }
  }
}

export function getQuotaPressure(): QuotaPressureState {
  return { ...pressureState };
}

export function subscribeQuotaPressure(
  listener: QuotaPressureListener,
): () => void {
  pressureListeners.add(listener);
  return () => {
    pressureListeners.delete(listener);
  };
}

export function clearQuotaPressure(): void {
  if (!pressureState.saturated) return;
  emitPressure({ saturated: false });
}

// ────────────────────────────────────────────────────────────────────────
// IndexedDB store eviction (whole-store clear by priority order)
// ────────────────────────────────────────────────────────────────────────

export type EvictStoreFn = (key: string) => Promise<boolean>;

let customEvictStore: EvictStoreFn | null = null;

/** Test-only seam to inject a deterministic store evictor. */
export function __setEvictStoreForTests(fn: EvictStoreFn | null): void {
  customEvictStore = fn;
}

/** Test-only reset of pressure state, listeners and custom evictor. */
export function __resetQuotaManagerForTests(): void {
  customEvictStore = null;
  pressureState = { saturated: false };
  pressureListeners.clear();
}

async function defaultEvictStore(key: string): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false;
  const [dbName, storeName] = key.split('/');
  if (!dbName) return false;

  try {
    if (typeof indexedDB.databases === 'function') {
      const dbs = await indexedDB.databases();
      if (!dbs.some((d) => d.name === dbName)) {
        return false;
      }
    }
    const db = await openDB(dbName);
    try {
      if (storeName) {
        if (!db.objectStoreNames.contains(storeName)) return false;
        await db.clear(storeName);
        return true;
      }
      const stores = Array.from(db.objectStoreNames);
      if (stores.length === 0) return false;
      for (const s of stores) {
        await db.clear(s);
      }
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function tierRank(tier: QuotaTier): number {
  if (tier === 'disposable') return 0;
  if (tier === 'normal') return 1;
  return 2;
}

/**
 * Evicts expendable IndexedDB stores in ascending `order` (whole-store
 * `db.clear`), strictly honoring `NEVER_EVICT`.
 *
 * Returns the list of keys that were actually cleared.
 */
export async function evictDisposable(opts?: {
  requestingTier?: QuotaTier;
  targets?: ReadonlyArray<EvictionTarget>;
}): Promise<string[]> {
  const maxEvictableRank =
    opts?.requestingTier === 'disposable'
      ? tierRank('disposable')
      : tierRank('normal');
  const targets = [...(opts?.targets ?? EVICTION_ORDER)].sort(
    (a, b) => a.order - b.order,
  );
  const evictFn = customEvictStore ?? defaultEvictStore;
  const evicted: string[] = [];

  for (const target of targets) {
    // Explicit veto: vital stores can never be purged even if passed in targets.
    if (NEVER_EVICT.has(target.key)) continue;
    if (target.tier === 'vital') continue;
    if (tierRank(target.tier) > maxEvictableRank) continue;

    const didEvict = await evictFn(target.key);
    if (didEvict) {
      evicted.push(target.key);
      logger.warn('storage_quota_evicted', {
        key: target.key,
        tier: target.tier,
        order: target.order,
      });
    }
  }

  return evicted;
}

/**
 * Executes an IndexedDB write guarded against `QuotaExceededError`.
 *
 * - Non-quota errors are rethrown untouched.
 * - On `QuotaExceededError`: invokes `onQuotaExceeded`, runs `evictDisposable`
 *   in priority order, and retries `write()` ONCE.
 * - If the retry still hits quota:
 *   - `vital` / `normal`: marks quota pressure as saturated and throws
 *     `StorageQuotaError` (never silently drops safety data).
 *   - `disposable`: tolerated cache failure — returns `undefined as T`.
 */
export async function writeWithQuotaGuard<T>(
  tier: QuotaTier,
  storageKey: string,
  write: () => Promise<T>,
  opts?: { onQuotaExceeded?: () => void },
): Promise<T> {
  try {
    const res = await write();
    if (tier === 'vital' && pressureState.saturated) {
      clearQuotaPressure();
    }
    return res;
  } catch (err) {
    if (!isQuotaExceededError(err)) {
      throw err;
    }

    opts?.onQuotaExceeded?.();
    await evictDisposable({ requestingTier: tier });

    try {
      const retryRes = await write();
      if (tier === 'vital' && pressureState.saturated) {
        clearQuotaPressure();
      }
      return retryRes;
    } catch (retryErr) {
      if (!isQuotaExceededError(retryErr)) {
        throw retryErr;
      }

      if (tier === 'disposable') {
        logger.warn('storage_quota_disposable_dropped', { storageKey });
        return undefined as T;
      }

      emitPressure({
        saturated: true,
        lastKey: storageKey,
        lastTier: tier,
        updatedAt: Date.now(),
      });
      throw new StorageQuotaError(
        `Almacenamiento local saturado al guardar "${storageKey}". Libera espacio en el dispositivo e intenta nuevamente.`,
        { tier, storageKey },
      );
    }
  }
}
