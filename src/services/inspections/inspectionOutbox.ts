// Praeventio Guard — Fase F.6 P1 #3 fix (PR #322 Codex review) + P42-03 photo blobs + P42-06 backoff/dead-letter + P42-02 offline completions.
//
// IndexedDB-backed outbox for offline inspection starts + observations + completions.
//
// STORAGE LAYOUT (DB_VERSION = 3, P42-02):
//   Database: `praeventio-inspections` (separate DB from the SLM queue
//     so the inspector quota doesn't fight the on-device model cache).
//   Stores:
//     - `pending_inspections` keyed by `id` (the client-generated
//       sessionId; same id the server sees so reconciliation is
//       trivial). Each row carries an `ownerUid` so a multi-user
//       device (kiosk/shared tablet) never flushes user A's queue
//       under user B's auth token.
//     - `pending_observations` keyed by `observationId`, also tagged
//       with `ownerUid` for the same isolation reason.
//     - `pending_observation_photos` keyed by `observationId` (v2):
//       stores binary `Blob` bytes in a dedicated store written in the
//       same transaction as `pending_observations` so v1 rows migrate
//       losslessly and metadata scans stay lightweight.
//     - `pending_completions` keyed by `id` (= `inspectionId`, v3):
//       stores offline inspection close requests so closing without
//       signal is durable and resumes on reconnect.

import { openDB, type IDBPDatabase } from 'idb';

// ────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────

export type OutboxSyncStatus = 'pending' | 'synced' | 'failed' | 'dead';

/** Maximum automatic retries before an observation/completion enters supervisable dead-letter (P42-06). */
export const MAX_OBSERVATION_ATTEMPTS = 5;

/** Exponential backoff base (2s) and cap (5 min) for failed outbox retries (P42-06). */
export const OBSERVATION_BACKOFF_BASE_MS = 2_000;
export const OBSERVATION_BACKOFF_MAX_MS = 5 * 60 * 1000;

export function computeObservationBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(
    OBSERVATION_BACKOFF_MAX_MS,
    OBSERVATION_BACKOFF_BASE_MS * Math.pow(2, exponent),
  );
}

export interface PendingInspection {
  /** Same id sent to the server. Stable across retries. */
  id: string;
  projectId: string;
  templateId: string;
  responsibleUid: string;
  ownerUid?: string;
  /** ISO timestamp captured on the device the moment the session opened. */
  startedAt: string;
  /** UNIX epoch ms — used to age out stuck entries. */
  enqueuedAt: number;
  status: OutboxSyncStatus;
  /** Last error message from a failed flush (debug aid; never shown raw to inspector). */
  lastError?: string;
  /** Attempts so far. */
  attempts: number;
  /** Marker that the server confirmed receipt. */
  syncedAt?: number;
}

export interface PendingObservation {
  observationId: string;
  inspectionId: string;
  projectId: string;
  /** Optional checklist item this observation answers. */
  itemId?: string;
  /** P42-01: structured checklist answer (yes/no/na) for `itemId`. */
  checklistAnswer?: 'yes' | 'no' | 'na';
  notes?: string;
  photoStoragePath?: string;
  /** P42-03: captured image binary persisted until uploaded to Storage. */
  photoBlob?: Blob;
  photoContentType?: string;
  photoSize?: number;
  /** P42-03: real remote Storage path once uploadBytes succeeds. */
  photoUploadedPath?: string;
  locationLatLng?: { lat: number; lng: number };
  ownerUid?: string;
  /** ISO recorded-at captured by the device at the moment of capture. */
  recordedAt: string;
  enqueuedAt: number;
  status: OutboxSyncStatus;
  lastError?: string;
  attempts: number;
  /** P42-06: UNIX epoch ms before which automatic flush skips this row. */
  nextAttemptAt?: number;
  /** P42-06: UNIX epoch ms when this row entered supervisable dead-letter. */
  deadLetterAt?: number;
  syncedAt?: number;
}

export interface PendingCompletion {
  /** Stable key (same as inspectionId — one pending completion per inspection). */
  id: string;
  projectId: string;
  inspectionId: string;
  ownerUid?: string;
  /** ISO timestamp captured on the device when the inspector requested completion. */
  completedAt: string;
  enqueuedAt: number;
  status: OutboxSyncStatus;
  attempts: number;
  lastError?: string;
  nextAttemptAt?: number;
  deadLetterAt?: number;
  syncedAt?: number;
}

interface StoredObservationPhoto {
  observationId: string;
  blob: Blob;
  contentType?: string;
  size?: number;
}

// ────────────────────────────────────────────────────────────────────────
// IndexedDB plumbing (with in-memory fallback for SSR / older jsdom)
// ────────────────────────────────────────────────────────────────────────

const DB_NAME = 'praeventio-inspections';
const DB_VERSION = 3;
const INSPECTIONS_STORE = 'pending_inspections';
const OBSERVATIONS_STORE = 'pending_observations';
const OBSERVATION_PHOTOS_STORE = 'pending_observation_photos';
const COMPLETIONS_STORE = 'pending_completions';

let dbPromise: Promise<IDBPDatabase> | null = null;

const memInspections = new Map<string, PendingInspection>();
const memObservations = new Map<string, PendingObservation>();
const memObservationPhotos = new Map<string, StoredObservationPhoto>();
const memCompletions = new Map<string, PendingCompletion>();

function hasIndexedDB(): boolean {
  return typeof indexedDB !== 'undefined';
}

function getDb(): Promise<IDBPDatabase> | null {
  if (!hasIndexedDB()) return null;
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(INSPECTIONS_STORE)) {
          db.createObjectStore(INSPECTIONS_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(OBSERVATIONS_STORE)) {
          db.createObjectStore(OBSERVATIONS_STORE, { keyPath: 'observationId' });
        }
        if (!db.objectStoreNames.contains(OBSERVATION_PHOTOS_STORE)) {
          db.createObjectStore(OBSERVATION_PHOTOS_STORE, {
            keyPath: 'observationId',
          });
        }
        if (!db.objectStoreNames.contains(COMPLETIONS_STORE)) {
          db.createObjectStore(COMPLETIONS_STORE, { keyPath: 'id' });
        }
      },
    });
  }
  return dbPromise;
}

/** Test-only: clears all state (DB handle + in-memory fallback + locks). */
export function __resetInspectionOutboxForTests(): void {
  dbPromise = null;
  memInspections.clear();
  memObservations.clear();
  memObservationPhotos.clear();
  memCompletions.clear();
  flushLockHeld = false;
}

// ────────────────────────────────────────────────────────────────────────
// Module-level flush lock (Codex round 2 hardening).
// ────────────────────────────────────────────────────────────────────────

let flushLockHeld = false;

export function acquireFlushLock(): boolean {
  if (flushLockHeld) return false;
  flushLockHeld = true;
  return true;
}

export function releaseFlushLock(): void {
  flushLockHeld = false;
}

export async function clearOutboxForOtherUsers(
  currentUid: string,
): Promise<number> {
  const db = getDb();
  let removed = 0;
  if (db) {
    const handle = await db;
    const insps = (await handle.getAll(INSPECTIONS_STORE)) as PendingInspection[];
    const obs = (await handle.getAll(OBSERVATIONS_STORE)) as PendingObservation[];
    const comps = (await handle.getAll(COMPLETIONS_STORE)) as PendingCompletion[];
    const stale = insps.filter(
      (i) => typeof i.ownerUid === 'string' && i.ownerUid !== currentUid,
    );
    const staleObs = obs.filter(
      (o) => typeof o.ownerUid === 'string' && o.ownerUid !== currentUid,
    );
    const staleComps = comps.filter(
      (c) => typeof c.ownerUid === 'string' && c.ownerUid !== currentUid,
    );
    if (stale.length) {
      const tx = handle.transaction(INSPECTIONS_STORE, 'readwrite');
      await Promise.all(stale.map((i) => tx.store.delete(i.id)));
      await tx.done;
    }
    if (staleObs.length) {
      const tx = handle.transaction(
        [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
        'readwrite',
      );
      await Promise.all(
        staleObs.flatMap((o) => [
          tx.objectStore(OBSERVATIONS_STORE).delete(o.observationId),
          tx.objectStore(OBSERVATION_PHOTOS_STORE).delete(o.observationId),
        ]),
      );
      await tx.done;
    }
    if (staleComps.length) {
      const tx = handle.transaction(COMPLETIONS_STORE, 'readwrite');
      await Promise.all(staleComps.map((c) => tx.store.delete(c.id)));
      await tx.done;
    }
    removed = stale.length + staleObs.length + staleComps.length;
    return removed;
  }
  for (const [k, v] of memInspections.entries()) {
    if (typeof v.ownerUid === 'string' && v.ownerUid !== currentUid) {
      memInspections.delete(k);
      removed++;
    }
  }
  for (const [k, v] of memObservations.entries()) {
    if (typeof v.ownerUid === 'string' && v.ownerUid !== currentUid) {
      memObservations.delete(k);
      memObservationPhotos.delete(k);
      removed++;
    }
  }
  for (const [k, v] of memCompletions.entries()) {
    if (typeof v.ownerUid === 'string' && v.ownerUid !== currentUid) {
      memCompletions.delete(k);
      removed++;
    }
  }
  return removed;
}

// ────────────────────────────────────────────────────────────────────────
// Inspection-level outbox API
// ────────────────────────────────────────────────────────────────────────

export async function enqueueInspectionStart(
  input: Omit<PendingInspection, 'enqueuedAt' | 'status' | 'attempts'>,
): Promise<PendingInspection> {
  const record: PendingInspection = {
    ...input,
    enqueuedAt: Date.now(),
    status: 'pending',
    attempts: 0,
  };
  const db = getDb();
  if (db) {
    await (await db).put(INSPECTIONS_STORE, record);
  } else {
    memInspections.set(record.id, record);
  }
  return record;
}

export async function listPendingInspections(
  ownerUid?: string,
): Promise<PendingInspection[]> {
  const db = getDb();
  const matchOwner = (i: PendingInspection): boolean => {
    if (!ownerUid) return true;
    if (typeof i.ownerUid !== 'string') return true; // legacy row
    return i.ownerUid === ownerUid;
  };
  if (db) {
    const all = (await (await db).getAll(INSPECTIONS_STORE)) as PendingInspection[];
    return all.filter((i) => i.status !== 'synced' && matchOwner(i));
  }
  return Array.from(memInspections.values()).filter(
    (i) => i.status !== 'synced' && matchOwner(i),
  );
}

export async function markInspectionSynced(id: string): Promise<void> {
  const db = getDb();
  if (db) {
    const existing = (await (await db).get(INSPECTIONS_STORE, id)) as
      | PendingInspection
      | undefined;
    if (!existing) return;
    await (await db).put(INSPECTIONS_STORE, {
      ...existing,
      status: 'synced',
      syncedAt: Date.now(),
    });
    return;
  }
  const existing = memInspections.get(id);
  if (existing) {
    memInspections.set(id, {
      ...existing,
      status: 'synced',
      syncedAt: Date.now(),
    });
  }
}

export async function markInspectionFailed(
  id: string,
  message: string,
): Promise<void> {
  const db = getDb();
  if (db) {
    const existing = (await (await db).get(INSPECTIONS_STORE, id)) as
      | PendingInspection
      | undefined;
    if (!existing) return;
    await (await db).put(INSPECTIONS_STORE, {
      ...existing,
      status: 'failed',
      lastError: message,
      attempts: existing.attempts + 1,
    });
    return;
  }
  const existing = memInspections.get(id);
  if (existing) {
    memInspections.set(id, {
      ...existing,
      status: 'failed',
      lastError: message,
      attempts: existing.attempts + 1,
    });
  }
}

export async function dropSyncedInspections(): Promise<number> {
  const db = getDb();
  if (db) {
    const all = (await (await db).getAll(INSPECTIONS_STORE)) as PendingInspection[];
    const synced = all.filter((i) => i.status === 'synced');
    const handle = await db;
    const tx = handle.transaction(INSPECTIONS_STORE, 'readwrite');
    await Promise.all(synced.map((i) => tx.store.delete(i.id)));
    await tx.done;
    return synced.length;
  }
  let count = 0;
  for (const [k, v] of memInspections.entries()) {
    if (v.status === 'synced') {
      memInspections.delete(k);
      count++;
    }
  }
  return count;
}

// ────────────────────────────────────────────────────────────────────────
// Observation-level outbox API
// ────────────────────────────────────────────────────────────────────────

export async function enqueueObservation(
  input: Omit<PendingObservation, 'enqueuedAt' | 'status' | 'attempts'>,
): Promise<PendingObservation> {
  const { photoBlob, ...meta } = input;
  const contentType =
    meta.photoContentType ?? (photoBlob?.type ? photoBlob.type : undefined);
  const size =
    meta.photoSize ?? (typeof photoBlob?.size === 'number' ? photoBlob.size : undefined);

  const metaRecord: PendingObservation = {
    ...meta,
    ...(contentType !== undefined ? { photoContentType: contentType } : {}),
    ...(size !== undefined ? { photoSize: size } : {}),
    enqueuedAt: Date.now(),
    status: 'pending',
    attempts: 0,
  };

  const db = getDb();
  if (db) {
    const handle = await db;
    const tx = handle.transaction(
      [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
      'readwrite',
    );
    await tx.objectStore(OBSERVATIONS_STORE).put(metaRecord);
    if (photoBlob) {
      const photoRow: StoredObservationPhoto = {
        observationId: metaRecord.observationId,
        blob: photoBlob,
        ...(contentType !== undefined ? { contentType } : {}),
        ...(size !== undefined ? { size } : {}),
      };
      await tx.objectStore(OBSERVATION_PHOTOS_STORE).put(photoRow);
    }
    await tx.done;
  } else {
    memObservations.set(metaRecord.observationId, metaRecord);
    if (photoBlob) {
      memObservationPhotos.set(metaRecord.observationId, {
        observationId: metaRecord.observationId,
        blob: photoBlob,
        ...(contentType !== undefined ? { contentType } : {}),
        ...(size !== undefined ? { size } : {}),
      });
    }
  }

  return photoBlob ? { ...metaRecord, photoBlob } : metaRecord;
}

export async function listPendingObservations(
  inspectionId?: string,
  ownerUid?: string,
): Promise<PendingObservation[]> {
  const db = getDb();
  let all: PendingObservation[];
  let photoByObsId: Map<string, StoredObservationPhoto>;

  if (db) {
    const handle = await db;
    const tx = handle.transaction(
      [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
      'readonly',
    );
    const [obsRows, photoRows] = await Promise.all([
      tx.objectStore(OBSERVATIONS_STORE).getAll() as Promise<PendingObservation[]>,
      tx.objectStore(OBSERVATION_PHOTOS_STORE).getAll() as Promise<StoredObservationPhoto[]>,
    ]);
    await tx.done;
    all = obsRows;
    photoByObsId = new Map(photoRows.map((p) => [p.observationId, p]));
  } else {
    all = Array.from(memObservations.values());
    photoByObsId = memObservationPhotos;
  }

  const matchOwner = (o: PendingObservation): boolean => {
    if (!ownerUid) return true;
    if (typeof o.ownerUid !== 'string') return true; // legacy row
    return o.ownerUid === ownerUid;
  };
  const pending = all
    .filter((o) => o.status !== 'synced' && matchOwner(o))
    .map((o) => {
      const photo = photoByObsId.get(o.observationId);
      return photo ? { ...o, photoBlob: photo.blob } : o;
    });
  return inspectionId
    ? pending.filter((o) => o.inspectionId === inspectionId)
    : pending;
}

export async function countPendingObservations(
  inspectionId?: string,
): Promise<number> {
  return (await listPendingObservations(inspectionId)).length;
}

export async function markObservationPhotoUploaded(
  observationId: string,
  uploaded: { path: string; size: number; contentType: string },
): Promise<void> {
  const db = getDb();
  if (db) {
    const handle = await db;
    const tx = handle.transaction(
      [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
      'readwrite',
    );
    const obsStore = tx.objectStore(OBSERVATIONS_STORE);
    const existing = (await obsStore.get(observationId)) as
      | PendingObservation
      | undefined;
    if (existing) {
      await obsStore.put({
        ...existing,
        photoStoragePath: uploaded.path,
        photoUploadedPath: uploaded.path,
        photoSize: uploaded.size,
        photoContentType: uploaded.contentType,
      });
    }
    await tx.objectStore(OBSERVATION_PHOTOS_STORE).delete(observationId);
    await tx.done;
    return;
  }
  const existing = memObservations.get(observationId);
  if (existing) {
    memObservations.set(observationId, {
      ...existing,
      photoStoragePath: uploaded.path,
      photoUploadedPath: uploaded.path,
      photoSize: uploaded.size,
      photoContentType: uploaded.contentType,
    });
  }
  memObservationPhotos.delete(observationId);
}

export async function markObservationSynced(
  observationId: string,
  uploaded?: { path?: string; size?: number; contentType?: string },
): Promise<void> {
  const db = getDb();
  if (db) {
    const handle = await db;
    const tx = handle.transaction(
      [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
      'readwrite',
    );
    const obsStore = tx.objectStore(OBSERVATIONS_STORE);
    const existing = (await obsStore.get(observationId)) as
      | PendingObservation
      | undefined;
    if (existing) {
      await obsStore.put({
        ...existing,
        ...(uploaded?.path
          ? { photoStoragePath: uploaded.path, photoUploadedPath: uploaded.path }
          : {}),
        ...(uploaded?.size !== undefined ? { photoSize: uploaded.size } : {}),
        ...(uploaded?.contentType !== undefined
          ? { photoContentType: uploaded.contentType }
          : {}),
        status: 'synced',
        nextAttemptAt: undefined,
        deadLetterAt: undefined,
        syncedAt: Date.now(),
      });
    }
    await tx.objectStore(OBSERVATION_PHOTOS_STORE).delete(observationId);
    await tx.done;
    return;
  }
  const existing = memObservations.get(observationId);
  if (existing) {
    memObservations.set(observationId, {
      ...existing,
      ...(uploaded?.path
        ? { photoStoragePath: uploaded.path, photoUploadedPath: uploaded.path }
        : {}),
      ...(uploaded?.size !== undefined ? { photoSize: uploaded.size } : {}),
      ...(uploaded?.contentType !== undefined
        ? { photoContentType: uploaded.contentType }
        : {}),
      status: 'synced',
      nextAttemptAt: undefined,
      deadLetterAt: undefined,
      syncedAt: Date.now(),
    });
  }
  memObservationPhotos.delete(observationId);
}

export async function markObservationFailed(
  observationId: string,
  message: string,
  options: { deadLetter?: boolean } = {},
): Promise<void> {
  const applyFailure = (existing: PendingObservation): PendingObservation => {
    const now = Date.now();
    const nextAttempts = existing.attempts + 1;
    const isDead =
      Boolean(options.deadLetter) || nextAttempts >= MAX_OBSERVATION_ATTEMPTS;
    return {
      ...existing,
      status: isDead ? 'dead' : 'failed',
      lastError: message,
      attempts: nextAttempts,
      nextAttemptAt: isDead
        ? undefined
        : now + computeObservationBackoffMs(nextAttempts),
      deadLetterAt: isDead ? now : undefined,
    };
  };

  const db = getDb();
  if (db) {
    const existing = (await (await db).get(OBSERVATIONS_STORE, observationId)) as
      | PendingObservation
      | undefined;
    if (!existing) return;
    await (await db).put(OBSERVATIONS_STORE, applyFailure(existing));
    return;
  }
  const existing = memObservations.get(observationId);
  if (existing) {
    memObservations.set(observationId, applyFailure(existing));
  }
}

export async function retryObservation(
  observationId: string,
): Promise<PendingObservation | null> {
  const resetRow = (existing: PendingObservation): PendingObservation => ({
    ...existing,
    status: 'pending',
    attempts: 0,
    lastError: undefined,
    nextAttemptAt: undefined,
    deadLetterAt: undefined,
  });

  const db = getDb();
  if (db) {
    const handle = await db;
    const existing = (await handle.get(OBSERVATIONS_STORE, observationId)) as
      | PendingObservation
      | undefined;
    if (!existing) return null;
    const next = resetRow(existing);
    await handle.put(OBSERVATIONS_STORE, next);
    return next;
  }
  const existing = memObservations.get(observationId);
  if (!existing) return null;
  const next = resetRow(existing);
  memObservations.set(observationId, next);
  return next;
}

export async function rekeyObservation(
  oldObservationId: string,
  newObservationId: string,
): Promise<PendingObservation | null> {
  const db = getDb();
  if (db) {
    const handle = await db;
    const tx = handle.transaction(
      [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
      'readwrite',
    );
    const obsStore = tx.objectStore(OBSERVATIONS_STORE);
    const photoStore = tx.objectStore(OBSERVATION_PHOTOS_STORE);
    const existing = (await obsStore.get(oldObservationId)) as
      | PendingObservation
      | undefined;
    if (!existing) {
      await tx.done;
      return null;
    }
    const existingPhoto = (await photoStore.get(oldObservationId)) as
      | StoredObservationPhoto
      | undefined;
    const next: PendingObservation = {
      ...existing,
      observationId: newObservationId,
      status: 'pending',
      attempts: existing.attempts + 1,
      lastError: undefined,
      nextAttemptAt: undefined,
      deadLetterAt: undefined,
    };
    await obsStore.delete(oldObservationId);
    await obsStore.put(next);
    if (existingPhoto) {
      await photoStore.delete(oldObservationId);
      await photoStore.put({
        ...existingPhoto,
        observationId: newObservationId,
      });
    }
    await tx.done;
    return existingPhoto ? { ...next, photoBlob: existingPhoto.blob } : next;
  }
  const existing = memObservations.get(oldObservationId);
  if (!existing) return null;
  const existingPhoto = memObservationPhotos.get(oldObservationId);
  const next: PendingObservation = {
    ...existing,
    observationId: newObservationId,
    status: 'pending',
    attempts: existing.attempts + 1,
    lastError: undefined,
    nextAttemptAt: undefined,
    deadLetterAt: undefined,
  };
  memObservations.delete(oldObservationId);
  memObservations.set(newObservationId, next);
  if (existingPhoto) {
    memObservationPhotos.delete(oldObservationId);
    memObservationPhotos.set(newObservationId, {
      ...existingPhoto,
      observationId: newObservationId,
    });
  }
  return existingPhoto ? { ...next, photoBlob: existingPhoto.blob } : next;
}

export async function dropSyncedObservations(): Promise<number> {
  const db = getDb();
  if (db) {
    const all = (await (await db).getAll(OBSERVATIONS_STORE)) as PendingObservation[];
    const synced = all.filter((o) => o.status === 'synced');
    const handle = await db;
    const tx = handle.transaction(
      [OBSERVATIONS_STORE, OBSERVATION_PHOTOS_STORE],
      'readwrite',
    );
    await Promise.all(
      synced.flatMap((o) => [
        tx.objectStore(OBSERVATIONS_STORE).delete(o.observationId),
        tx.objectStore(OBSERVATION_PHOTOS_STORE).delete(o.observationId),
      ]),
    );
    await tx.done;
    return synced.length;
  }
  let count = 0;
  for (const [k, v] of memObservations.entries()) {
    if (v.status === 'synced') {
      memObservations.delete(k);
      memObservationPhotos.delete(k);
      count++;
    }
  }
  return count;
}

// ────────────────────────────────────────────────────────────────────────
// Completion-level outbox API (P42-02)
// ────────────────────────────────────────────────────────────────────────

export async function enqueueCompletion(
  input: Omit<PendingCompletion, 'enqueuedAt' | 'status' | 'attempts'>,
): Promise<PendingCompletion> {
  const record: PendingCompletion = {
    ...input,
    enqueuedAt: Date.now(),
    status: 'pending',
    attempts: 0,
  };
  const db = getDb();
  if (db) {
    await (await db).put(COMPLETIONS_STORE, record);
  } else {
    memCompletions.set(record.id, record);
  }
  return record;
}

export async function listPendingCompletions(
  ownerUid?: string,
): Promise<PendingCompletion[]> {
  const db = getDb();
  const matchOwner = (c: PendingCompletion): boolean => {
    if (!ownerUid) return true;
    if (typeof c.ownerUid !== 'string') return true;
    return c.ownerUid === ownerUid;
  };
  if (db) {
    const all = (await (await db).getAll(COMPLETIONS_STORE)) as PendingCompletion[];
    return all.filter((c) => c.status !== 'synced' && matchOwner(c));
  }
  return Array.from(memCompletions.values()).filter(
    (c) => c.status !== 'synced' && matchOwner(c),
  );
}

export async function markCompletionSynced(id: string): Promise<void> {
  const db = getDb();
  if (db) {
    const existing = (await (await db).get(COMPLETIONS_STORE, id)) as
      | PendingCompletion
      | undefined;
    if (!existing) return;
    await (await db).put(COMPLETIONS_STORE, {
      ...existing,
      status: 'synced',
      nextAttemptAt: undefined,
      deadLetterAt: undefined,
      syncedAt: Date.now(),
    });
    return;
  }
  const existing = memCompletions.get(id);
  if (existing) {
    memCompletions.set(id, {
      ...existing,
      status: 'synced',
      nextAttemptAt: undefined,
      deadLetterAt: undefined,
      syncedAt: Date.now(),
    });
  }
}

export async function markCompletionFailed(
  id: string,
  message: string,
  options: { deadLetter?: boolean } = {},
): Promise<void> {
  const applyFailure = (existing: PendingCompletion): PendingCompletion => {
    const now = Date.now();
    const nextAttempts = existing.attempts + 1;
    const isDead =
      Boolean(options.deadLetter) || nextAttempts >= MAX_OBSERVATION_ATTEMPTS;
    return {
      ...existing,
      status: isDead ? 'dead' : 'failed',
      lastError: message,
      attempts: nextAttempts,
      nextAttemptAt: isDead
        ? undefined
        : now + computeObservationBackoffMs(nextAttempts),
      deadLetterAt: isDead ? now : undefined,
    };
  };

  const db = getDb();
  if (db) {
    const existing = (await (await db).get(COMPLETIONS_STORE, id)) as
      | PendingCompletion
      | undefined;
    if (!existing) return;
    await (await db).put(COMPLETIONS_STORE, applyFailure(existing));
    return;
  }
  const existing = memCompletions.get(id);
  if (existing) {
    memCompletions.set(id, applyFailure(existing));
  }
}

export async function retryCompletion(
  id: string,
): Promise<PendingCompletion | null> {
  const resetRow = (existing: PendingCompletion): PendingCompletion => ({
    ...existing,
    status: 'pending',
    attempts: 0,
    lastError: undefined,
    nextAttemptAt: undefined,
    deadLetterAt: undefined,
  });

  const db = getDb();
  if (db) {
    const handle = await db;
    const existing = (await handle.get(COMPLETIONS_STORE, id)) as
      | PendingCompletion
      | undefined;
    if (!existing) return null;
    const next = resetRow(existing);
    await handle.put(COMPLETIONS_STORE, next);
    return next;
  }
  const existing = memCompletions.get(id);
  if (!existing) return null;
  const next = resetRow(existing);
  memCompletions.set(id, next);
  return next;
}

export async function dropSyncedCompletions(): Promise<number> {
  const db = getDb();
  if (db) {
    const all = (await (await db).getAll(COMPLETIONS_STORE)) as PendingCompletion[];
    const synced = all.filter((c) => c.status === 'synced');
    const handle = await db;
    const tx = handle.transaction(COMPLETIONS_STORE, 'readwrite');
    await Promise.all(synced.map((c) => tx.store.delete(c.id)));
    await tx.done;
    return synced.length;
  }
  let count = 0;
  for (const [k, v] of memCompletions.entries()) {
    if (v.status === 'synced') {
      memCompletions.delete(k);
      count++;
    }
  }
  return count;
}
