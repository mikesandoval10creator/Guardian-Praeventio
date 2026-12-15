import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DocumentForRead, ReadReceipt } from './readReceiptService';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  listeners: new Set<() => void>(),
  failNextSetPathPrefix: null as string | null,
  failNextUpdate: false,
}));

vi.mock('../firebase', () => {
  const makeRef = (path: string) => ({ path });
  const emitAll = () => {
    for (const listener of state.listeners) listener();
  };
  return {
    db: { __fake: true },
    collection: (_db: unknown, path: string) => ({ path }),
    doc: (_db: unknown, colPath: string, id: string) => makeRef(`${colPath}/${id}`),
    query: (col: { path: string }) => col,
    orderBy: () => ({}),
    limit: () => ({}),
    getDocs: async (q: { path: string }) => {
      const prefix = `${q.path}/`;
      const matched = Array.from(state.docs.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ id: k.slice(prefix.length), data: () => v }));
      return { docs: matched, forEach: (cb: (d: (typeof matched)[number]) => void) => matched.forEach(cb) };
    },
    setDoc: async (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      if (state.failNextSetPathPrefix && ref.path.startsWith(state.failNextSetPathPrefix)) {
        state.failNextSetPathPrefix = null;
        throw new Error('simulated_firestore_write_failure');
      }
      const prev = opts?.merge ? (state.docs.get(ref.path) ?? {}) : {};
      state.docs.set(ref.path, { ...prev, ...data });
      emitAll();
    },
    updateDoc: async (ref: { path: string }, patch: Record<string, unknown>) => {
      if (state.failNextUpdate) {
        state.failNextUpdate = false;
        throw new Error('simulated_firestore_update_failure');
      }
      const existing = state.docs.get(ref.path);
      if (!existing) throw new Error(`missing doc ${ref.path}`);
      state.docs.set(ref.path, { ...existing, ...patch });
      emitAll();
    },
    onSnapshot: (
      col: { path: string },
      onNext: (snap: { forEach: (cb: (d: { data: () => unknown }) => void) => void }) => void,
    ) => {
      const notify = () => {
        const prefix = `${col.path}/`;
        const matched = Array.from(state.docs.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([, v]) => ({ data: () => v }));
        onNext({ forEach: (cb) => matched.forEach(cb) });
      };
      state.listeners.add(notify);
      notify();
      return () => {
        state.listeners.delete(notify);
      };
    },
  };
});

import {
  saveDocumentForRead,
  saveReceipt,
  acknowledgeReceiptInFirestore,
  subscribeReceiptsForDocument,
} from './readReceiptStore';

const PROJECT_ID = 'proj-ds44';

function sampleDoc(): DocumentForRead {
  return {
    id: 'doc-riohs-01',
    version: 1,
    title: 'Reglamento Interno RIOHS 2026',
    audience: { workerUids: ['w-1', 'w-2'] },
    publishedAt: '2026-05-01T10:00:00.000Z',
    readDeadlineDays: 7,
    authorUid: 'sup-1',
  };
}

function sampleReceipt(workerUid = 'w-1'): ReadReceipt {
  return {
    documentId: 'doc-riohs-01',
    workerUid,
    documentVersion: 1,
    status: 'pending',
    acknowledgedAt: null,
    deadlineAt: '2026-05-08T10:00:00.000Z',
  };
}

beforeEach(() => {
  state.docs.clear();
  state.listeners.clear();
  state.failNextSetPathPrefix = null;
  state.failNextUpdate = false;
});

describe('readReceiptStore', () => {
  it('persists document and composite-keyed receipt consistently', async () => {
    const docData = sampleDoc();
    const receipt = sampleReceipt('w-1');

    await saveDocumentForRead(PROJECT_ID, docData);
    await saveReceipt(PROJECT_ID, receipt);

    const storedDoc = state.docs.get(`projects/${PROJECT_ID}/documents_for_read/${docData.id}`);
    const storedReceipt = state.docs.get(`projects/${PROJECT_ID}/read_receipts/doc-riohs-01__w-1`);

    expect(storedDoc).toMatchObject({ id: 'doc-riohs-01', authorUid: 'sup-1' });
    expect(storedReceipt).toMatchObject({
      documentId: 'doc-riohs-01',
      workerUid: 'w-1',
      status: 'pending',
    });
  });

  it('rejects empty projectId or missing documentId/workerUid on saveReceipt', async () => {
    await expect(saveReceipt('', sampleReceipt())).rejects.toThrow(/projectId/);
    await expect(
      saveReceipt(PROJECT_ID, { ...sampleReceipt(), documentId: '' }),
    ).rejects.toThrow(/documentId/);
  });

  it('acknowledgeReceiptInFirestore updates only the receipt without rewriting the document', async () => {
    const docData = sampleDoc();
    await saveDocumentForRead(PROJECT_ID, docData);
    await saveReceipt(PROJECT_ID, sampleReceipt('w-1'));

    const docBefore = { ...state.docs.get(`projects/${PROJECT_ID}/documents_for_read/${docData.id}`) };
    await acknowledgeReceiptInFirestore(
      PROJECT_ID,
      docData.id,
      'w-1',
      '2026-05-02T09:30:00.000Z',
    );

    const docAfter = state.docs.get(`projects/${PROJECT_ID}/documents_for_read/${docData.id}`);
    const receiptAfter = state.docs.get(`projects/${PROJECT_ID}/read_receipts/doc-riohs-01__w-1`);

    expect(docAfter).toEqual(docBefore);
    expect(receiptAfter).toMatchObject({
      status: 'acknowledged',
      acknowledgedAt: '2026-05-02T09:30:00.000Z',
    });
  });

  it('subscribeReceiptsForDocument filters by documentId and emits updates reactively', async () => {
    await saveReceipt(PROJECT_ID, sampleReceipt('w-1'));
    await saveReceipt(PROJECT_ID, {
      ...sampleReceipt('w-2'),
      documentId: 'other-doc',
    });

    const snapshots: ReadReceipt[][] = [];
    const unsub = subscribeReceiptsForDocument(PROJECT_ID, 'doc-riohs-01', (list) => {
      snapshots.push(list);
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toHaveLength(1);
    expect(snapshots[0][0].workerUid).toBe('w-1');

    await acknowledgeReceiptInFirestore(PROJECT_ID, 'doc-riohs-01', 'w-1', '2026-05-02T12:00:00.000Z');
    expect(snapshots.at(-1)?.[0].status).toBe('acknowledged');
    unsub();
  });

  it('surfaces receipt write failures without fabricating a stored receipt', async () => {
    state.failNextSetPathPrefix = `projects/${PROJECT_ID}/read_receipts/`;
    await expect(saveReceipt(PROJECT_ID, sampleReceipt('w-1'))).rejects.toThrow(
      /simulated_firestore_write_failure/,
    );
    expect(state.docs.has(`projects/${PROJECT_ID}/read_receipts/doc-riohs-01__w-1`)).toBe(false);
  });

  it('returns empty list immediately when projectId or documentId is empty', () => {
    const received: ReadReceipt[][] = [];
    const unsub = subscribeReceiptsForDocument('', 'doc-riohs-01', (r) => received.push(r));
    expect(received).toEqual([[]]);
    unsub();
  });
});
