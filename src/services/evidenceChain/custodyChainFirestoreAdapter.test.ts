import { describe, it, expect } from 'vitest';
import {
  CustodyChainAdapter,
  type CustodyFirestoreDb,
  type CustodyFirestoreTransaction,
} from './custodyChainFirestoreAdapter.js';
import { createFakeFirestore } from '../../test/fakeFirestore.js';
import { registerArtifact, recordAccess } from './custodyChainService.js';

function makeArtifact(over: { uploadedByUid?: string; linkedNodeId?: string; payload?: string } = {}) {
  return registerArtifact({
    kind: 'photo',
    mimeType: 'image/jpeg',
    bytes: new TextEncoder().encode(over.payload ?? 'evidence-photo-bytes'),
    uploadedByUid: over.uploadedByUid ?? 'w1',
    linkedNodeId: over.linkedNodeId ?? 'incident-1',
    now: new Date('2026-05-11T10:00:00Z'),
  });
}

function withTransactionalFake(base: ReturnType<typeof createFakeFirestore>): CustodyFirestoreDb {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    collection: (path: string) => base.collection(path),
    runTransaction<T>(fn: (tx: CustodyFirestoreTransaction) => Promise<T>): Promise<T> {
      const tx: CustodyFirestoreTransaction = {
        get: (ref) => ref.get(),
        update: (ref, data) => ref.update(data),
        set: (ref, data, opts) => ref.set(data, opts),
      };
      const run = chain.then(() => fn(tx), () => fn(tx));
      chain = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

describe('CustodyChainAdapter', () => {
  it('saveArtifact + getArtifact persiste y recupera por hash', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const { artifact } = makeArtifact();
    await a.saveArtifact(artifact);
    const got = await a.getArtifact(artifact.id);
    expect(got?.id).toBe(artifact.id);
    expect(got?.kind).toBe('photo');
  });

  it('appendEvent + listEvents en subcollection ordenado desc', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const { artifact, event: uploadEvent } = makeArtifact();
    await a.saveArtifact(artifact);
    await a.appendEvent(uploadEvent);
    const accessEvent = recordAccess(
      artifact,
      'supervisor-1',
      'supervisor',
      undefined,
      new Date('2026-05-11T11:00:00Z'),
    );
    await a.appendEvent(accessEvent);
    const events = await a.listEvents(artifact.id);
    expect(events).toHaveLength(2);
    expect(events[0].eventKind).toBe('access'); // más reciente primero
    expect(events[1].eventKind).toBe('upload');
  });

  it('markReplaced setea replacedByHash y replacedAt', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const { artifact } = makeArtifact();
    await a.saveArtifact(artifact);
    const replacementHash = 'a'.repeat(64);
    await a.markReplaced(artifact.id, replacementHash, '2026-05-11T12:00:00Z');
    const got = await a.getArtifact(artifact.id);
    expect(got?.replacedByHash).toBe(replacementHash);
    expect(got?.replacedAt).toBe('2026-05-11T12:00:00Z');
  });

  it('markReplacedTx valida existencia de origen/destino y serializa reemplazos concurrentes', async () => {
    const base = createFakeFirestore();
    const a = new CustodyChainAdapter(withTransactionalFake(base), 't1');
    const { artifact: orig } = makeArtifact({ payload: 'orig-bytes' });
    const { artifact: targetA } = makeArtifact({ payload: 'target-a-bytes' });
    const { artifact: targetB } = makeArtifact({ payload: 'target-b-bytes' });
    await a.saveArtifact(orig);
    await a.saveArtifact(targetA);
    await a.saveArtifact(targetB);

    // Missing replacement target → replacement_not_found
    const missingTarget = await a.markReplacedTx(orig.id, '0'.repeat(64), '2026-05-11T12:00:00Z');
    expect(missingTarget).toEqual({ ok: false, reason: 'replacement_not_found' });

    // Concurrent race → exactly one succeeds, the other gets already_replaced
    const [r1, r2] = await Promise.all([
      a.markReplacedTx(orig.id, targetA.id, '2026-05-11T12:00:00Z'),
      a.markReplacedTx(orig.id, targetB.id, '2026-05-11T12:00:01Z'),
    ]);
    expect([r1.ok, r2.ok].sort()).toEqual([false, true]);
    const loser = r1.ok ? r2 : r1;
    expect(loser).toEqual({ ok: false, reason: 'already_replaced' });
    const winnerHash = r1.ok ? targetA.id : targetB.id;
    const got = await a.getArtifact(orig.id);
    expect(got?.replacedByHash).toBe(winnerHash);
  });

  it('listArtifactsForNode filtra por linkedNodeId', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const { artifact: art1 } = makeArtifact({ linkedNodeId: 'inc-A', payload: 'a' });
    const { artifact: art2 } = makeArtifact({ linkedNodeId: 'inc-A', payload: 'b' });
    const { artifact: art3 } = makeArtifact({ linkedNodeId: 'inc-B', payload: 'c' });
    await a.saveArtifact(art1);
    await a.saveArtifact(art2);
    await a.saveArtifact(art3);
    const list = await a.listArtifactsForNode('inc-A');
    expect(list).toHaveLength(2);
    expect(list.every((art) => art.linkedNodeId === 'inc-A')).toBe(true);
  });

  it('no pierde eventos en la misma marca de tiempo (sin colisión de doc id)', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const { artifact, event: uploadEvent } = makeArtifact();
    await a.saveArtifact(artifact);
    // Dos eventos de custodia en el MISMO instante (mismo `at`).
    const sameInstant = new Date('2026-05-11T10:00:00Z');
    const access1 = recordAccess(artifact, 'auditor-1', 'auditor', undefined, sameInstant);
    const access2 = recordAccess(artifact, 'auditor-2', 'auditor', undefined, sameInstant);
    expect(access1.at).toBe(access2.at); // precondición: timestamp idéntico
    await a.appendEvent(uploadEvent);
    await a.appendEvent(access1);
    await a.appendEvent(access2);
    const events = await a.listEvents(artifact.id);
    // 3 eventos distintos persistidos — el segundo acceso NO sobre-escribe al primero.
    expect(events).toHaveLength(3);
    const accessActors = events
      .filter((e) => e.eventKind === 'access')
      .map((e) => e.actorUid)
      .sort();
    expect(accessActors).toEqual(['auditor-1', 'auditor-2']);
  });

  it('doc ids de eventos son únicos aunque compartan timestamp', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const { artifact } = makeArtifact();
    await a.saveArtifact(artifact);
    const at = new Date('2026-05-11T10:00:00Z');
    await a.appendEvent(recordAccess(artifact, 'x', 'auditor', undefined, at));
    await a.appendEvent(recordAccess(artifact, 'y', 'auditor', undefined, at));
    // Inspecciona la subcollection cruda: dos doc ids distintos para el mismo `at`.
    // El separador `_` es el contrato del esquema de id — si el esquema cambia,
    // estas aserciones fallan a propósito.
    const raw = db._dump().get(`tenants/t1/evidence_artifacts/${artifact.id}/events`);
    expect(raw).toBeDefined();
    expect(raw!.size).toBe(2);
    const ids = Array.from(raw!.keys());
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((id) => id.startsWith('2026-05-11T10:00:00.000Z_'))).toBe(true);
  });

  it('subcollections aisladas por artifact hash', async () => {
    const db = createFakeFirestore();
    const a = new CustodyChainAdapter(db, 't1');
    const r1 = makeArtifact({ payload: 'foto-1' });
    const r2 = makeArtifact({ payload: 'foto-2' });
    await a.saveArtifact(r1.artifact);
    await a.saveArtifact(r2.artifact);
    await a.appendEvent(r1.event);
    await a.appendEvent(r2.event);
    const events1 = await a.listEvents(r1.artifact.id);
    const events2 = await a.listEvents(r2.artifact.id);
    expect(events1).toHaveLength(1);
    expect(events2).toHaveLength(1);
    expect(events1[0].artifactHash).toBe(r1.artifact.id);
    expect(events2[0].artifactHash).toBe(r2.artifact.id);
  });
});
