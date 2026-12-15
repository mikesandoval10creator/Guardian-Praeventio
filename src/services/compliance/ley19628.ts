import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { logger } from '../../utils/logger.js';
import { PROCESSING_ACTIVITIES, type ProcessingActivity } from './processingActivities.js';
// Praeventio Guard — Sprint 23 Bucket FF.
//
// Compliance service for **Ley 19.628 sobre Protección de la Vida Privada**
// (Chile, modificada por Ley 21.719 — "Ley de Datos Personales" 2024). The
// surface mirrors the GDPR data-subject rights (Article 15–22) so the same
// machinery covers tenants who eventually fall under EU jurisdiction or
// expect parity with their international counterparts:
//
//   • Consent recording + revocation per finalidad (purpose).
//   • Registro de Actividades de Tratamiento (RAT, Article 30 GDPR equiv.).
//   • Data-subject access / rectification / erasure / portability requests.
//
// Architectural note — Firestore is injected through `MinimalComplianceDb`
// (the same pattern used by `assertProjectMember`). This keeps the unit
// tests deterministic and free of `firebase-admin` coupling. The production
// caller (`src/server/routes/compliance.ts`) injects `getFirestore()`.
//
// Retention nuance — eraseUserData(uid, { keepLegalRecords: true }) preserves
// `audit_logs/*` and any `incidents/*` row referencing the uid because Ley
// 16.744 + DS 594 require a 7-year retention window for occupational-safety
// records. Erasure of those rows would break the SUSESO oversight contract
// and is therefore explicitly opt-in (default: keep legal records).

/* eslint-disable @typescript-eslint/no-explicit-any */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ConsentPurpose =
  | 'core_service'
  | 'geolocation'
  | 'analytics'
  | 'marketing'
  | 'research_anonymized';

export type LegalBasis =
  | 'consent'
  | 'contract'
  | 'legal_obligation'
  | 'vital_interest'
  | 'public_task'
  | 'legitimate_interest';

export interface ConsentRecord {
  uid: string;
  purpose: ConsentPurpose;
  granted: boolean;
  grantedAt: number;
  revokedAt?: number;
  legalBasis: LegalBasis;
  /** "consent_v1.0" — pin so we can prove what text the user agreed to. */
  textVersion: string;
}

export const DATA_ACCESS_REQUEST_TYPES = [
  'access',
  'rectification',
  'erasure',
  'portability',
] as const;
export type DataAccessRequestType = (typeof DATA_ACCESS_REQUEST_TYPES)[number];

export type DataAccessRequestStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'rejected';

export interface DataAccessRequest {
  id: string;
  uid: string;
  type: DataAccessRequestType;
  status: DataAccessRequestStatus;
  requestedAt: number;
  /** Verified caller who created the request; uid remains the data subject. */
  requestedByUid?: string;
  /** Optional reason supplied when creating the request. */
  reason?: string;
  completedAt?: number;
  /** Signed URL to the .json/.zip export. Set on `completed` only. */
  exportedToUrl?: string;
  /** Optional payload for rectification requests (field → new value). */
  rectificationPayload?: Record<string, unknown>;
  /** Public rejection code; never an internal exception message. */
  rejectionReason?: string;
  /** Sprint 31 Bucket MM (tarea P1 privacidad) — persistidos al crear el
   *  request para que el control de vencimiento se calcule desde el dato
   *  guardando, no desde un recalculo cada vez que se relée. */
  /** ISO-3166-1 alpha-2 país declarado por el titular. */
  subjectCountry?: string;
  /** Override opcional de residencia de procesamiento. */
  dataResidency?: string;
  /** Régimen aplicable (p.ej. 'LGPD', 'Ley-21.719-CL', 'GDPR'). */
  regime?: string;
  /** Días de plazo que aplican según el régimen. */
  deadlineDays?: number;
  /** Fecha absoluta (ms epoch) de vencimiento. Es la suma persisted
   *  requestedAt + deadlineDays*DAY. */
  deadlineAt?: number;
  /** Regla de plazo usada (p.ej. 'LGPD-art-18', '21.719-art-15'). */
  deadlineRule?: string;
}

/**
 * Registro de Actividades de Tratamiento — Article 30 GDPR equivalent.
 *
 * The catalog is exposed publicly via GET /api/compliance/processing-activities
 * so any data subject (or a SERNAC inspector) can audit what we do with their
 * personal data without a formal access request.
 */
export type { ProcessingActivity } from './processingActivities.js';

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * Internal RAT — catálogo de actividades de tratamiento.
 *
 * IDs are stable so they can be referenced from external compliance
 * documents without breaking when the human-readable name changes.
 */
export { PROCESSING_ACTIVITIES } from './processingActivities.js';

// ---------------------------------------------------------------------------
// MinimalDb — injected for testability
// ---------------------------------------------------------------------------

/**
 * Subset of `admin.firestore.Firestore` we actually consume. Mirrors the
 * shape used by `assertProjectMember` so tests can build a tiny in-memory
 * fake without pulling in `firebase-admin`.
 */
export interface MinimalDocSnap {
  exists: boolean;
  id: string;
  data(): any;
}

export interface MinimalQuerySnap {
  empty: boolean;
  docs: MinimalDocSnap[];
}

export interface MinimalDocRef {
  id: string;
  get(): Promise<MinimalDocSnap>;
  set(data: any, options?: { merge?: boolean }): Promise<void>;
  update(data: any): Promise<void>;
  delete(): Promise<void>;
}

export interface MinimalCollectionRef {
  doc(id?: string): MinimalDocRef;
  add(data: any): Promise<MinimalDocRef>;
  get(): Promise<MinimalQuerySnap>;
  where(field: string, op: string, value: any): MinimalCollectionRef;
}

export interface MinimalTransaction {
  get(ref: MinimalDocRef): Promise<MinimalDocSnap>;
  update(ref: MinimalDocRef, data: any): void | Promise<void>;
}

export interface MinimalComplianceDb {
  collection(name: string): MinimalCollectionRef;
  runTransaction?<T>(fn: (tx: MinimalTransaction) => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ComplianceError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'ComplianceError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

// ---------------------------------------------------------------------------
// Collection paths
// ---------------------------------------------------------------------------

const CONSENTS_COLLECTION = 'compliance_consents';
// Exported: src/server/routes/compliance.ts re-persists the erasure request
// row (compliance evidence) after eraseUserData sweeps the subject's docs.
export const REQUESTS_COLLECTION = 'compliance_data_requests';

function consentDocId(uid: string, purpose: ConsentPurpose): string {
  return `${uid}__${purpose}`;
}

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

export async function recordConsent(
  db: MinimalComplianceDb,
  record: Omit<ConsentRecord, 'grantedAt'> & { grantedAt?: number },
): Promise<ConsentRecord> {
  if (!record.uid || record.uid.length === 0) {
    throw new ComplianceError('invalid_uid', 'uid is required', 400);
  }
  const persisted: ConsentRecord = {
    uid: record.uid,
    purpose: record.purpose,
    granted: record.granted,
    legalBasis: record.legalBasis,
    textVersion: record.textVersion,
    grantedAt: record.grantedAt ?? Date.now(),
  };
  await db
    .collection(CONSENTS_COLLECTION)
    .doc(consentDocId(record.uid, record.purpose))
    .set(
      record.granted
        ? { ...persisted, revokedAt: FieldValue.delete() }
        : persisted,
      { merge: true },
    );
  return persisted;
}

export async function revokeConsent(
  db: MinimalComplianceDb,
  uid: string,
  purpose: ConsentPurpose,
): Promise<void> {
  if (purpose === 'core_service') {
    // core_service is required to operate the platform — revoking it is
    // semantically the same as account deletion. Force the user through
    // the eraseUserData flow instead of silently breaking the app.
    throw new ComplianceError(
      'core_consent_required',
      'core_service consent cannot be revoked without account erasure. Use the erasure request flow.',
      409,
    );
  }
  const ref = db
    .collection(CONSENTS_COLLECTION)
    .doc(consentDocId(uid, purpose));
  const snap = await ref.get();
  if (!snap.exists) {
    // Nothing to revoke — a fresh user revoking a consent they never gave.
    // Treat as idempotent success.
    return;
  }
  await ref.update({ granted: false, revokedAt: Date.now() });
}

export async function getConsentStatus(
  db: MinimalComplianceDb,
  uid: string,
): Promise<Record<string, ConsentRecord>> {
  const snap = await db
    .collection(CONSENTS_COLLECTION)
    .where('uid', '==', uid)
    .get();
  const out: Record<string, ConsentRecord> = {};
  for (const doc of snap.docs) {
    const data = doc.data() as ConsentRecord;
    if (data && data.purpose) {
      out[data.purpose] = data;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Data-subject requests
// ---------------------------------------------------------------------------

/**
 * Tarea P1 privacidad: cálculo LOCAL (en el service layer) del régimen
 * aplicable y la deadline correspondiente, sin acoplar a las funciones
 * de routes/. Idempotente — la misma country+residence siempre produce
 * la misma (regime, deadlineDays).
 */
export function computeRegimeAndDeadline(
  subjectCountry?: string,
  dataResidency?: string,
): { regime: string | null; deadlineDays: number | null } {
  const country = (subjectCountry ?? '').toUpperCase();
  const residency = (dataResidency ?? subjectCountry ?? '').toUpperCase();
  const c = country || residency;
  if (c === 'BR') return { regime: 'LGPD', deadlineDays: 15 };
  if (c === 'CL') return { regime: 'Ley-21.719', deadlineDays: 15 };
  if (['DE', 'FR', 'IT', 'ES', 'NL', 'PT', 'IE', 'AT', 'BE', 'FI', 'SE', 'DK', 'PL', 'CZ', 'RO', 'GR', 'HU'].includes(c)) {
    return { regime: 'GDPR', deadlineDays: 30 };
  }
  // Default conservador: 30 días. Si el país es desconocido pero existe
  // procesamiento, esto NUNCA silencia la deadline — el runbook pide
  // siempre honrar la fecha persistida, no un default silencioso.
  if (!subjectCountry && !dataResidency) {
    return { regime: null, deadlineDays: null };
  }
  return { regime: 'default', deadlineDays: 30 };
}

export async function requestDataAccess(
  db: MinimalComplianceDb,
  uid: string,
  type: DataAccessRequestType,
  extras?: {
    requestedByUid?: string;
    reason?: string;
    rectificationPayload?: Record<string, unknown>;
    subjectCountry?: string;
    dataResidency?: string;
  },
): Promise<DataAccessRequest> {
  if (!uid) {
    throw new ComplianceError('invalid_uid', 'uid is required', 400);
  }
  if (!DATA_ACCESS_REQUEST_TYPES.includes(type)) {
    throw new ComplianceError('invalid_type', `Unsupported request type: ${type}`, 400);
  }
  const requestedAt = Date.now();
  // Tarea P1 privacidad: persistir el contexto regulatorio para que el
  // control de vencimiento NO dependa de recalcularlo al recargar.
  // Cálculo del régimen y deadline (mismo shape que en la ruta HTTP).
  // Se mantiene aquí para que la persistencia sea independiente del
  // router — un job o un test puede crear un request con la deadline
  // ya persistida, sin rezar para que el router haya pasado.
  const calc = computeRegimeAndDeadline(extras?.subjectCountry, extras?.dataResidency);
  const DAY_MS = 24 * 60 * 60 * 1000;
  const payload: Record<string, unknown> = {
    uid,
    type,
    status: 'pending' as DataAccessRequestStatus,
    requestedAt,
  };
  if (extras?.requestedByUid !== undefined) {
    payload.requestedByUid = extras.requestedByUid;
  }
  if (extras?.reason !== undefined) {
    payload.reason = extras.reason;
  }
  if (extras?.rectificationPayload !== undefined) {
    payload.rectificationPayload = extras.rectificationPayload;
  }
  if (extras?.subjectCountry) {
    payload.subjectCountry = extras.subjectCountry;
  }
  if (extras?.dataResidency) {
    payload.dataResidency = extras.dataResidency;
  }
  if (calc.regime) {
    payload.regime = calc.regime;
  }
  if (calc.deadlineDays !== null) {
    payload.deadlineDays = calc.deadlineDays;
    payload.deadlineAt = requestedAt + calc.deadlineDays * DAY_MS;
    payload.deadlineRule = `${calc.regime ?? 'default'}-art-deadline`;
  }
  const ref = await db.collection(REQUESTS_COLLECTION).add(payload);
  const snap = await ref.get();
  const data = snap.data() as Omit<DataAccessRequest, 'id'>;
  return { id: snap.id, ...data };
}

export async function listDataAccessRequests(
  db: MinimalComplianceDb,
  uid: string,
  limit: number = 50,
): Promise<DataAccessRequest[]> {
  if (!uid) {
    throw new ComplianceError('invalid_uid', 'uid is required', 400);
  }
  const safeLimit = Math.max(1, Math.min(limit, 50));
  // Tarea P1 privacidad: el listado NUNCA acepta un uid del cliente;
  // lo lee de auth en el route y lo pasa aquí. El filtro where(uid==)
  // garantiza aislamiento aun si el caller tiene un bug.
  const snap = await db
    .collection(REQUESTS_COLLECTION)
    .where('uid', '==', uid)
    .get();
  return snap.docs
    .map((doc) => ({ id: doc.id, ...(doc.data() as Omit<DataAccessRequest, 'id'>) }))
    .sort((a, b) => b.requestedAt - a.requestedAt)
    .slice(0, safeLimit);
}

export async function getDataAccessRequest(
  db: MinimalComplianceDb,
  requestId: string,
): Promise<DataAccessRequest | null> {
  const snap = await db.collection(REQUESTS_COLLECTION).doc(requestId).get();
  if (!snap.exists) return null;
  const data = snap.data() as Omit<DataAccessRequest, 'id'>;
  return { id: snap.id, ...data };
}

/**
 * Wired by a background worker. Marks the row as `processing` and
 * dispatches to the appropriate handler. Idempotent — a second call on a
 * `completed` row is a no-op.
 */
export async function processDataAccessRequest(
  db: MinimalComplianceDb,
  requestId: string,
  handlers: {
    onExport?: (req: DataAccessRequest) => Promise<{ downloadUrl: string }>;
    onErase?: (req: DataAccessRequest) => Promise<void>;
    onRectify?: (req: DataAccessRequest) => Promise<void>;
  } = {},
): Promise<DataAccessRequest> {
  const ref = db.collection(REQUESTS_COLLECTION).doc(requestId);
  const claim = async (): Promise<
    { outcome: 'claimed'; current: DataAccessRequest } | { outcome: 'completed'; current: DataAccessRequest }
  > => {
    const evaluateAndClaim = async (
      readSnap: () => Promise<MinimalDocSnap>,
      writeClaim: (data: Record<string, unknown>) => void | Promise<void>,
    ) => {
      const snap = await readSnap();
      if (!snap.exists) {
        throw new ComplianceError('not_found', 'Request not found', 404);
      }
      const current = { id: snap.id, ...(snap.data() as Omit<DataAccessRequest, 'id'>) };
      if (current.status === 'completed') {
        return { outcome: 'completed' as const, current };
      }
      if (current.status === 'processing') {
        throw new ComplianceError('already_processing', 'Request is already being processed', 409);
      }
      const processingClaimedAt = Date.now();
      await writeClaim({
        status: 'processing' as DataAccessRequestStatus,
        processingClaimedAt,
      });
      return { outcome: 'claimed' as const, current: { ...current, processingClaimedAt } };
    };

    if (typeof db.runTransaction === 'function') {
      return db.runTransaction((tx) =>
        evaluateAndClaim(
          () => tx.get(ref),
          (patch) => tx.update(ref, patch),
        ),
      );
    }

    return evaluateAndClaim(
      () => ref.get(),
      (patch) => ref.update(patch),
    );
  };

  const claimResult = await claim();
  if (claimResult.outcome === 'completed') {
    return claimResult.current;
  }
  const current = claimResult.current;

  let exportedToUrl: string | undefined;
  try {
    if ((current.type === 'access' || current.type === 'portability') && handlers.onExport) {
      const result = await handlers.onExport(current);
      exportedToUrl = result.downloadUrl;
    } else if (current.type === 'erasure' && handlers.onErase) {
      await handlers.onErase(current);
    } else if (current.type === 'rectification' && handlers.onRectify) {
      await handlers.onRectify(current);
    } else {
      throw new ComplianceError(
        'handler_missing',
        'No handler is configured for this request type',
        500,
      );
    }
    const finalPatch: Partial<DataAccessRequest> = {
      status: 'completed',
      completedAt: Date.now(),
    };
    if (exportedToUrl) finalPatch.exportedToUrl = exportedToUrl;
    await ref.update({ ...finalPatch, rejectionReason: FieldValue.delete() });
    const completed = { ...current, ...finalPatch };
    delete completed.rejectionReason;
    return completed;
  } catch (err) {
    logger.error('compliance_data_request_processing_failed', err, {
      requestId,
      type: current.type,
    });
    await ref.update({
      status: 'rejected' as DataAccessRequestStatus,
      completedAt: Date.now(),
      rejectionReason: 'processing_failed',
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Export / erasure
// ---------------------------------------------------------------------------

type SubjectFieldByCollection = {
  users: 'uid';
  [CONSENTS_COLLECTION]: keyof Pick<ConsentRecord, 'uid'>;
  [REQUESTS_COLLECTION]: keyof Pick<DataAccessRequest, 'uid'>;
  curriculum_claims: 'uid';
  gamification_xp: 'uid';
  commute_sessions: 'uid';
  notifications: 'recipientUid';
};

type SubjectCollection = {
  [Name in keyof SubjectFieldByCollection]: { name: Name; uidField: SubjectFieldByCollection[Name] };
}[keyof SubjectFieldByCollection];

/** Shared allowlist for subject-scoped export and erasure. */
const EXPORTABLE_COLLECTIONS = [
  { name: 'users', uidField: 'uid' },
  { name: CONSENTS_COLLECTION, uidField: 'uid' },
  { name: REQUESTS_COLLECTION, uidField: 'uid' },
  { name: 'curriculum_claims', uidField: 'uid' },
  { name: 'gamification_xp', uidField: 'uid' },
  { name: 'commute_sessions', uidField: 'uid' },
  { name: 'notifications', uidField: 'recipientUid' },
] as const satisfies readonly SubjectCollection[];

/**
 * Collections preserved when `keepLegalRecords: true` (default). Driven by
 * Ley 16.744 / DS 594 obligations — we cannot lose audit and incident
 * trails for 7 years post-event.
 */
const LEGAL_RETENTION_COLLECTIONS = ['audit_logs', 'incidents', 'sos_alerts'];

export async function exportUserData(
  db: MinimalComplianceDb,
  uid: string,
): Promise<{ data: Record<string, unknown[]>; exportedAt: number; uid: string; incomplete: string[] }> {
  if (!uid) {
    throw new ComplianceError('invalid_uid', 'uid is required', 400);
  }
  const data: Record<string, unknown[]> = {};
  const incomplete: string[] = [];
  for (const { name, uidField } of EXPORTABLE_COLLECTIONS) {
    try {
      const snap = await db.collection(name).where(uidField, '==', uid).get();
      const rows: unknown[] = [];
      for (const doc of snap.docs) {
        const docData = doc.data();
        // Belt-and-braces: never include a row whose uid mismatches.
        // If a future caller forgets the .where filter, this still
        // protects against cross-tenant leak.
        if (docData?.[uidField] === uid) {
          rows.push({ id: doc.id, ...docData });
        }
      }
      data[name] = rows;
    } catch {
      // An absent collection is a successful empty snapshot, not a read error.
      // Keep the legacy data shape but explicitly distinguish failed reads.
      data[name] = [];
      incomplete.push(name);
      logger.warn('compliance_export_collection_failed', { collection: name });
    }
  }
  return { data, exportedAt: Date.now(), uid, incomplete };
}

function assertErasureSubject(
  snap: MinimalQuerySnap,
  uidField: string,
  uid: string,
  collection: string,
): void {
  // Validate the whole snapshot before deleting any row in this collection.
  if (snap.docs.some((doc) => doc.data()?.[uidField] !== uid)) {
    logger.warn('compliance_erasure_subject_mismatch', { collection });
    throw new ComplianceError(
      'erasure_subject_mismatch',
      'Erasure stopped: document subject does not match the request.',
      409,
    );
  }
}

export async function eraseUserData(
  db: MinimalComplianceDb,
  uid: string,
  options: { keepLegalRecords?: boolean } = {},
): Promise<{ erased: string[]; preserved: string[] }> {
  if (!uid) {
    throw new ComplianceError('invalid_uid', 'uid is required', 400);
  }
  const keepLegal = options.keepLegalRecords ?? true;
  const erased: string[] = [];
  const preserved: string[] = [];

  for (const { name, uidField } of EXPORTABLE_COLLECTIONS) {
    // [P0][privacidad/ARCO] Hy3-audit 3c3aa66d-73fe-81b2-827f-d9f98cd398c5
    // (reabierto 2026-08-24): el catch {} original silenciaba CUALQUIER
    // error (red, permisos, transient failure), no solo "missing
    // collection". Firestore `.collection().where().get()` NO falla si
    // la colección no existe (retorna snapshot vacío), así que el try
    // original no era necesario. Lo quitamos: cualquier error de
    // borrado en una colección se PROPAGA hacia el caller, que
    // escribirá arco_erasure_failed en vez de marcar completed con
    // datos vivos.
    const snap = await db.collection(name).where(uidField, '==', uid).get();
    assertErasureSubject(snap, uidField, uid, name);
    let count = 0;
    for (const doc of snap.docs) {
      await db.collection(name).doc(doc.id).delete();
      count += 1;
    }
    if (count > 0) erased.push(`${name}:${count}`);
  }

  if (keepLegal) {
    for (const collection of LEGAL_RETENTION_COLLECTIONS) {
      preserved.push(collection);
    }
  } else {
    for (const collection of LEGAL_RETENTION_COLLECTIONS) {
      // Audit / incident rows index uid as `userId` (audit_logs) or
      // `reporterUid` (incidents). Try both.
      for (const field of ['userId', 'reporterUid', 'workerUid', 'uid']) {
        const snap = await db.collection(collection).where(field, '==', uid).get();
        assertErasureSubject(snap, field, uid, collection);
        for (const doc of snap.docs) {
          await db.collection(collection).doc(doc.id).delete();
        }
      }
      // Like the regular sweep, failures must propagate rather than report success.
      erased.push(`${collection}:legal_purged`);
    }
  }

  return { erased, preserved };
}

// ---------------------------------------------------------------------------
// RAT helpers
// ---------------------------------------------------------------------------

export function getProcessingActivities(): ProcessingActivity[] {
  return PROCESSING_ACTIVITIES;
}

export function findProcessingActivity(
  id: string,
): ProcessingActivity | undefined {
  return PROCESSING_ACTIVITIES.find((a) => a.id === id);
}
