// Persistence #11: custodyChainService adapter.
// Schema:
//   tenants/{tid}/evidence_artifacts/{hash}            ← content-addressed
//   tenants/{tid}/evidence_artifacts/{hash}/events/{at}_{randomId} ← custody log subcoll
//
// Indexes: (uploadedByUid, uploadedAt desc), (linkedNodeId), (kind, uploadedAt desc)
// Events subcollection: (at desc), (eventKind, at desc)
//
// Content-addressing: doc id = SHA-256 hash. Re-uploading identical bytes
// is naturally idempotent at the storage layer.

import type { EvidenceArtifact, CustodyEvent } from './custodyChainService.js';
import { randomId } from '../../utils/randomId.js';

export interface CustodyFirestoreTransaction {
  get(ref: any): Promise<{ exists: boolean; data(): any }>;
  update(ref: any, data: Record<string, unknown>): any;
  set?(ref: any, data: Record<string, unknown>, options?: { merge?: boolean }): any;
}

export interface CustodyFirestoreDb {
  collection(path: string): any;
  runTransaction?<T>(
    fn: (tx: CustodyFirestoreTransaction) => Promise<T>,
  ): Promise<T>;
}

export type MarkReplacedTxOutcome =
  | { ok: true; original: EvidenceArtifact }
  | { ok: false; reason: 'artifact_not_found' | 'replacement_not_found' | 'already_replaced' };

const ART_PATH = (tid: string) => `tenants/${tid}/evidence_artifacts`;
const EV_PATH = (tid: string, hash: string) =>
  `tenants/${tid}/evidence_artifacts/${hash}/events`;

export class CustodyChainAdapter {
  constructor(
    private readonly db: CustodyFirestoreDb,
    private readonly tenantId: string,
  ) {}

  /** Persist artifact metadata. Doc id = hash (content-addressed). */
  async saveArtifact(artifact: EvidenceArtifact): Promise<void> {
    await this.db.collection(ART_PATH(this.tenantId)).doc(artifact.id).set(artifact);
  }

  async getArtifact(hash: string): Promise<EvidenceArtifact | null> {
    const snap = await this.db.collection(ART_PATH(this.tenantId)).doc(hash).get();
    return snap.exists ? (snap.data() as EvidenceArtifact) : null;
  }

  async markReplaced(
    hash: string,
    replacedByHash: string,
    replacedAt: string,
  ): Promise<void> {
    await this.db
      .collection(ART_PATH(this.tenantId))
      .doc(hash)
      .update({ replacedByHash, replacedAt });
  }

  /**
   * Atomically mark `hash` as replaced by `replacedByHash` inside a Firestore
   * transaction (Audit-2026-12-16 P1).
   *
   * Why a transaction instead of `getArtifact()` + `markReplaced()`:
   *   1. Prevents a TOCTOU race where two concurrent replace requests both read
   *      `replacedByHash === undefined`, pass the engine check, and the second
   *      overwrites the chain pointer of the first.
   *   2. Verifies inside the same tenant-scoped collection (`ART_PATH`) that
   *      `replacedByHash` actually exists, preventing dangling chain pointers
   *      or cross-tenant references.
   */
  async markReplacedTx(
    hash: string,
    replacedByHash: string,
    replacedAt: string,
  ): Promise<MarkReplacedTxOutcome> {
    if (typeof this.db.runTransaction !== 'function') {
      throw new Error('CustodyChainAdapter.markReplacedTx requires db.runTransaction');
    }
    const col = this.db.collection(ART_PATH(this.tenantId));
    const originalRef = col.doc(hash);
    const targetRef = col.doc(replacedByHash);

    return this.db.runTransaction(async (tx) => {
      const [origSnap, targetSnap] = await Promise.all([
        tx.get(originalRef),
        tx.get(targetRef),
      ]);
      if (!origSnap.exists) {
        return { ok: false, reason: 'artifact_not_found' } as const;
      }
      if (!targetSnap.exists) {
        return { ok: false, reason: 'replacement_not_found' } as const;
      }
      const original = origSnap.data() as EvidenceArtifact;
      if (original.replacedByHash) {
        return { ok: false, reason: 'already_replaced' } as const;
      }
      tx.update(originalRef, { replacedByHash, replacedAt });
      return { ok: true, original } as const;
    });
  }

  async appendEvent(event: CustodyEvent): Promise<void> {
    // Doc id = `${at}_${randomId()}`. The ISO `at` prefix keeps ids roughly
    // time-sortable for debugging; randomId() (crypto.randomUUID) guarantees
    // uniqueness so two custody events stamped at the same instant CANNOT
    // collide/overwrite — the custody trail is append-only. Reads order by the
    // `at` field (see listEvents), not by doc id, so this is read-safe.
    const eventId = `${event.at}_${randomId()}`;
    await this.db
      .collection(EV_PATH(this.tenantId, event.artifactHash))
      .doc(eventId)
      .set(event);
  }

  async listEvents(hash: string, limitN = 200): Promise<CustodyEvent[]> {
    const snap = await this.db
      .collection(EV_PATH(this.tenantId, hash))
      .orderBy('at', 'desc')
      .limit(limitN)
      .get();
    return snap.docs.map((d: any) => d.data() as CustodyEvent);
  }

  async listArtifactsForNode(linkedNodeId: string, limitN = 100): Promise<EvidenceArtifact[]> {
    const snap = await this.db
      .collection(ART_PATH(this.tenantId))
      .where('linkedNodeId', '==', linkedNodeId)
      .orderBy('uploadedAt', 'desc')
      .limit(limitN)
      .get();
    return snap.docs.map((d: any) => d.data() as EvidenceArtifact);
  }
}
