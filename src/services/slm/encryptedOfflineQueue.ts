/**
 * Encrypted IndexedDB-backed offline session queue.
 *
 * Side-by-side variant of `offlineQueue.ts` that persists every queued
 * `{query, response}` pair with the SLM response wrapped in an AES-256-GCM
 * envelope (see `../security/browserEnvelope.ts`). The envelope is unwrapped
 * with the device-bound, non-exportable KEK persisted by
 * `../security/deviceKek.ts`.
 *
 * Audit-2026-12-15 (QuotaExceededError): `offline_sessions` is user evidence
 * (tier `vital`, in `NEVER_EVICT`). Every `db.put(STORE_NAME, ...)` runs under
 * `writeWithQuotaGuard('vital', 'praeventio-slm/offline_sessions', ...)` so
 * expendable SLM model blobs (`praeventio-slm/models`) are evicted first.
 */

import { openDB, type IDBPDatabase } from 'idb';

import {
  decryptEnvelope,
  encryptEnvelope,
  validateEnvelope,
  type BrowserEnvelope,
} from '../security/browserEnvelope';
import { getOrCreateDeviceKek, tryGetDeviceKek } from '../security/deviceKek';
import { signPayload, currentKeyId } from './hmac';
import type { SLMQuery, SLMResponse } from './types';
import { randomId } from '../../utils/randomId';
import {
  StorageQuotaError,
  writeWithQuotaGuard,
} from '../offline/quotaManager';

const DB_NAME = 'praeventio-slm';
const STORE_NAME = 'offline_sessions';
const QUOTA_STORAGE_KEY = `${DB_NAME}/${STORE_NAME}`;
const DB_VERSION = 2;
const MODEL_CACHE_STORE = 'models';

const ENCRYPTION_VERSION = 'v1' as const;
type EncryptionVersion = typeof ENCRYPTION_VERSION;

export interface QueuedSession {
  id: string;
  query: SLMQuery;
  response: SLMResponse;
  createdAt: number;
  reconciled: boolean;
  hmac?: string;
  hmacKeyId?: string;
  projectId?: string;
  tenantId?: string;
  uid?: string;
}

export interface SessionContext {
  projectId?: string;
  tenantId?: string;
  uid?: string;
}

interface EncryptedRecord {
  id: string;
  queryEnvelope: BrowserEnvelope;
  responseEnvelope: BrowserEnvelope;
  createdAt: number;
  reconciled: boolean;
  hmac?: string;
  hmacKeyId?: string;
  projectId?: string;
  tenantId?: string;
  uid?: string;
  encryptionVersion: EncryptionVersion;
}

interface LegacyPlaintextRecord {
  id: string;
  query: SLMQuery;
  response: SLMResponse;
  createdAt: number;
  reconciled: boolean;
  hmac?: string;
  encryptionVersion?: undefined;
  responseEnvelope?: undefined;
}

type StoredRecord = EncryptedRecord | LegacyPlaintextRecord;

export class EncryptedQueueUnavailableError extends Error {
  constructor(
    public readonly code:
      | 'KEK_UNAVAILABLE'
      | 'KEK_MISSING'
      | 'BAD_ENVELOPE'
      | 'BAD_RECORD',
    msg: string,
  ) {
    super(`[${code}] ${msg}`);
    this.name = 'EncryptedQueueUnavailableError';
  }
}

export function canonicalForHmac(input: {
  id: string;
  query: SLMQuery;
  response: SLMResponse;
  createdAt: number;
  projectId?: string;
  tenantId?: string;
  uid?: string;
}): string {
  return JSON.stringify(sortKeysDeep(input));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = sortKeysDeep(obj[k]);
    }
    return out;
  }
  return value;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(MODEL_CACHE_STORE)) {
          db.createObjectStore(MODEL_CACHE_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      },
    });
  }
  return dbPromise;
}

export function __resetEncryptedOfflineQueueForTests(): void {
  dbPromise = null;
}

function newId(): string {
  return randomId();
}

function asUnavailable(
  code: EncryptedQueueUnavailableError['code'],
  err: unknown,
): EncryptedQueueUnavailableError {
  const msg = err instanceof Error ? err.message : String(err);
  return new EncryptedQueueUnavailableError(code, msg);
}

async function requireKek(reason: 'enqueue' | 'read'): Promise<CryptoKey> {
  try {
    if (reason === 'read') {
      const existing = await tryGetDeviceKek();
      if (!existing) {
        throw new EncryptedQueueUnavailableError(
          'KEK_MISSING',
          'device KEK not present — ciphertexts are unrecoverable',
        );
      }
      return existing;
    }
    return await getOrCreateDeviceKek();
  } catch (err) {
    if (err instanceof EncryptedQueueUnavailableError) throw err;
    throw asUnavailable('KEK_UNAVAILABLE', err);
  }
}

function isEncryptedRecord(r: StoredRecord): r is EncryptedRecord {
  return (
    r.encryptionVersion === ENCRYPTION_VERSION &&
    typeof r.responseEnvelope === 'object' &&
    r.responseEnvelope !== null &&
    typeof r.queryEnvelope === 'object' &&
    r.queryEnvelope !== null
  );
}

export async function enqueueSession(
  query: SLMQuery,
  response: SLMResponse,
  context: SessionContext = {},
): Promise<string> {
  const kek = await requireKek('enqueue');
  const db = await getDb();
  const id = newId();
  const createdAt = Date.now();
  const { projectId, tenantId, uid } = context;

  const hmac = await signPayload(
    canonicalForHmac({ id, query, response, createdAt, projectId, tenantId, uid }),
  );
  const hmacKeyId = await currentKeyId();

  let queryEnvelope: BrowserEnvelope;
  let responseEnvelope: BrowserEnvelope;
  try {
    queryEnvelope = await encryptEnvelope(JSON.stringify(query), kek, id);
    responseEnvelope = await encryptEnvelope(JSON.stringify(response), kek, id);
  } catch (err) {
    throw asUnavailable('BAD_ENVELOPE', err);
  }

  const record: EncryptedRecord = {
    id,
    queryEnvelope,
    responseEnvelope,
    createdAt,
    reconciled: false,
    hmac,
    hmacKeyId,
    projectId,
    tenantId,
    uid,
    encryptionVersion: ENCRYPTION_VERSION,
  };
  await writeWithQuotaGuard('vital', QUOTA_STORAGE_KEY, () =>
    db.put(STORE_NAME, record),
  );

  void (async () => {
    try {
      const all = (await db.getAll(STORE_NAME)) as StoredRecord[];
      const queue_depth_after = all.filter((s) => s.reconciled === false).length;
      const { analytics } = await import('../analytics');
      await analytics.track('slm.queue.grew', {
        queue_depth_after,
        session_id: record.id,
      });
    } catch {
      /* analytics MUST NOT break the enqueue contract */
    }
  })();

  return record.id;
}

async function decryptOne(
  record: StoredRecord,
  kek: CryptoKey,
): Promise<QueuedSession> {
  if (!isEncryptedRecord(record)) {
    throw new EncryptedQueueUnavailableError(
      'BAD_RECORD',
      `record "${record.id}" is legacy plaintext — call migrateLegacyQueueEntries() first`,
    );
  }
  try {
    validateEnvelope(record.queryEnvelope);
    validateEnvelope(record.responseEnvelope);
  } catch (err) {
    throw asUnavailable('BAD_ENVELOPE', err);
  }
  let queryPlaintext: string;
  let responsePlaintext: string;
  try {
    queryPlaintext = await decryptEnvelope(record.queryEnvelope, kek);
    responsePlaintext = await decryptEnvelope(record.responseEnvelope, kek);
  } catch (err) {
    throw asUnavailable('BAD_ENVELOPE', err);
  }
  let query: SLMQuery;
  let response: SLMResponse;
  try {
    query = JSON.parse(queryPlaintext) as SLMQuery;
    response = JSON.parse(responsePlaintext) as SLMResponse;
  } catch (err) {
    throw asUnavailable('BAD_RECORD', err);
  }
  return {
    id: record.id,
    query,
    response,
    createdAt: record.createdAt,
    reconciled: record.reconciled,
    hmac: record.hmac,
    hmacKeyId: record.hmacKeyId,
    projectId: record.projectId,
    tenantId: record.tenantId,
    uid: record.uid,
  };
}

export async function listPending(): Promise<QueuedSession[]> {
  const db = await getDb();
  const all = (await db.getAll(STORE_NAME)) as StoredRecord[];
  const pending = all
    .filter((s) => s.reconciled === false)
    .sort((a, b) => a.createdAt - b.createdAt);
  if (pending.length === 0) return [];

  const kek = await requireKek('read');
  const out: QueuedSession[] = [];
  for (const rec of pending) {
    out.push(await decryptOne(rec, kek));
  }
  return out;
}

export async function deleteSession(id: string): Promise<void> {
  const db = await getDb();
  await db.delete(STORE_NAME, id);
}

export async function markReconciled(id: string): Promise<void> {
  const db = await getDb();
  const existing = (await db.get(STORE_NAME, id)) as StoredRecord | undefined;
  if (!existing) {
    throw new Error(
      `encryptedOfflineQueue.markReconciled: unknown session id "${id}"`,
    );
  }
  if (existing.reconciled) return;
  await writeWithQuotaGuard('vital', QUOTA_STORAGE_KEY, () =>
    db.put(STORE_NAME, { ...existing, reconciled: true }),
  );
}

export async function clearReconciled(): Promise<number> {
  const db = await getDb();
  const all = (await db.getAll(STORE_NAME)) as StoredRecord[];
  const toDelete = all.filter((s) => s.reconciled === true);
  const tx = db.transaction(STORE_NAME, 'readwrite');
  await Promise.all(toDelete.map((s) => tx.store.delete(s.id)));
  await tx.done;
  return toDelete.length;
}

export interface MigrationResult {
  scanned: number;
  migrated: number;
  skipped: number;
  failed: number;
}

export async function migrateLegacyQueueEntries(): Promise<MigrationResult> {
  const db = await getDb();
  const all = (await db.getAll(STORE_NAME)) as StoredRecord[];
  const result: MigrationResult = {
    scanned: all.length,
    migrated: 0,
    skipped: 0,
    failed: 0,
  };
  if (all.length === 0) return result;

  const legacy = all.filter(
    (r): r is LegacyPlaintextRecord => !isEncryptedRecord(r),
  );
  result.skipped = all.length - legacy.length;
  if (legacy.length === 0) return result;

  const kek = await requireKek('enqueue');

  for (const rec of legacy) {
    if (!rec.response || typeof rec.response !== 'object') {
      result.failed += 1;
      continue;
    }
    try {
      const [queryEnvelope, responseEnvelope] = await Promise.all([
        encryptEnvelope(JSON.stringify(rec.query), kek, rec.id),
        encryptEnvelope(JSON.stringify(rec.response), kek, rec.id),
      ]);
      const migrated: EncryptedRecord = {
        id: rec.id,
        createdAt: rec.createdAt,
        reconciled: rec.reconciled,
        hmac: rec.hmac,
        queryEnvelope,
        responseEnvelope,
        encryptionVersion: ENCRYPTION_VERSION,
      };
      await writeWithQuotaGuard('vital', QUOTA_STORAGE_KEY, () =>
        db.put(STORE_NAME, migrated),
      );
      result.migrated += 1;
    } catch (err) {
      if (err instanceof StorageQuotaError) throw err;
      result.failed += 1;
    }
  }

  return result;
}

export const ENCRYPTION_FEATURE_FLAG = 'praeventio:slm:queue-encryption:v1';

export function isEncryptedQueueEnabled(): boolean {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    return ls?.getItem(ENCRYPTION_FEATURE_FLAG) === 'on';
  } catch {
    return false;
  }
}
