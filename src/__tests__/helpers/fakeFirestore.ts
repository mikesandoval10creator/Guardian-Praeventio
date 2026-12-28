// Reusable in-memory Firestore-admin fake for real-router supertest coverage
// (Plan v3 Fase 1 — server lever). The existing test-server.ts InMemoryFirestore
// is flat (no subcollections, no orderBy/getAll/range ops/transactions), which
// most src/server/routes/* handlers need. This fake supports the full surface
// the routes actually use so we can mount the REAL routers and exercise them.
//
// Usage (per test file — vi.mock must be hoisted, so use a holder):
//
//   const H = vi.hoisted(() => ({ db: null }));
//   vi.mock('firebase-admin', () => adminMock(() => H.db));
//   import { createFakeFirestore } from '../helpers/fakeFirestore';
//   beforeEach(() => { H.db = createFakeFirestore(); H.db._seed('projects/p1', {...}); });
//
// Paths are slash-joined: 'projects/p1/workers/w1'. A collection path has an
// odd segment count from a doc's perspective; we don't enforce that — `where`
// just scans docs that live directly under the queried collection path.

type DocData = Record<string, unknown>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isDocSnap(v: unknown): v is FakeDocSnap {
  return typeof v === 'object' && v !== null && typeof (v as { data?: unknown }).data === 'function';
}

function getField(doc: DocData | undefined, path: string): unknown {
  if (!doc) return undefined;
  return path.split('.').reduce<unknown>((acc, k) => (acc == null ? acc : (acc as DocData)[k]), doc);
}
function setField(target: DocData, path: string, value: unknown): void {
  const parts = path.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]] as DocData;
  }
  cur[parts[parts.length - 1]] = value;
}
function deleteField(target: DocData, path: string): void {
  const parts = path.split('.');
  let cur: DocData = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur[parts[i]])) return;
    cur = cur[parts[i]] as DocData;
  }
  delete cur[parts[parts.length - 1]];
}

interface FV { __fv: string; items?: unknown[]; n?: number }
function isFV(v: unknown): v is FV {
  return isPlainObject(v) && typeof (v as { __fv?: unknown }).__fv === 'string';
}

export const FieldValue = {
  serverTimestamp: (): FV => ({ __fv: 'serverTimestamp' }),
  arrayUnion: (...items: unknown[]): FV => ({ __fv: 'arrayUnion', items }),
  arrayRemove: (...items: unknown[]): FV => ({ __fv: 'arrayRemove', items }),
  increment: (n: number): FV => ({ __fv: 'increment', n }),
  delete: (): FV => ({ __fv: 'delete' }),
};

export const Timestamp = {
  now: () => ({ toDate: () => new Date(), toMillis: () => Date.now(), seconds: 0, nanoseconds: 0 }),
  fromDate: (d: Date) => ({ toDate: () => d, toMillis: () => d.getTime() }),
  fromMillis: (ms: number) => ({ toDate: () => new Date(ms), toMillis: () => ms }),
};

function applyWrite(base: DocData, patch: DocData, opts: { merge?: boolean } = {}): DocData {
  const out: DocData = opts.merge ? { ...base } : {};
  if (!opts.merge) {
    // set without merge replaces — but still resolve FieldValues.
    for (const [k, v] of Object.entries(patch)) writeOne(out, k, v, base);
    return out;
  }
  for (const [k, v] of Object.entries(patch)) writeOne(out, k, v, base);
  return out;
}
function writeOne(out: DocData, k: string, v: unknown, base: DocData): void {
  if (isFV(v)) {
    const cur = getField(base, k);
    if (v.__fv === 'serverTimestamp') setField(out, k, new Date().toISOString());
    else if (v.__fv === 'arrayUnion') {
      const arr = Array.isArray(cur) ? [...cur] : [];
      for (const it of v.items ?? []) if (!arr.includes(it)) arr.push(it);
      setField(out, k, arr);
    } else if (v.__fv === 'arrayRemove') {
      setField(out, k, Array.isArray(cur) ? cur.filter((x) => !(v.items ?? []).includes(x)) : []);
    } else if (v.__fv === 'increment') {
      setField(out, k, (typeof cur === 'number' ? cur : 0) + (v.n ?? 0));
    } else if (v.__fv === 'delete') {
      deleteField(out, k);
    }
  } else {
    setField(out, k, v);
  }
}

interface Filter { field: string; op: string; value: unknown }
function passes(doc: DocData, f: Filter): boolean {
  const v = getField(doc, f.field);
  switch (f.op) {
    case '==': return v === f.value;
    case '!=': return v !== f.value;
    case '>': return (v as number) > (f.value as number);
    case '>=': return (v as number) >= (f.value as number);
    case '<': return (v as number) < (f.value as number);
    case '<=': return (v as number) <= (f.value as number);
    case 'in': return Array.isArray(f.value) && f.value.includes(v);
    case 'not-in': return Array.isArray(f.value) && !f.value.includes(v);
    case 'array-contains': return Array.isArray(v) && v.includes(f.value);
    case 'array-contains-any': return Array.isArray(v) && Array.isArray(f.value) && f.value.some((x) => v.includes(x));
    default: return false;
  }
}

export interface FakeFirestore {
  collection(path: string): FakeCollectionRef;
  doc(path: string): FakeDocRef;
  /**
   * Collection-group query over all `{name}` collections (anonymizeUser).
   * Optional so legacy test shims that polyfill it with a conditional
   * (`if (proxy.collectionGroup)`) keep type-checking — a required method
   * makes that guard always-truthy (TS2774).
   */
  collectionGroup?(name: string): FakeQuery;
  getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]>;
  runTransaction<T>(fn: (txn: FakeTxn) => Promise<T>): Promise<T>;
  batch(): FakeBatch;
  _seed(path: string, data: DocData): void;
  _dump(): Record<string, DocData>;
  _store: Map<string, DocData>;
  /**
   * Test hook: make subsequent `.get()` calls (doc + query) REJECT for any
   * path containing `pathSubstring` (default `''` = every read fails). Enables
   * testing fail-closed / read-degradation handlers. Resets when a fresh
   * instance is created in `beforeEach`.
   */
  _failReads(pathSubstring?: string): void;
}
interface FakeDocSnap { id: string; exists: boolean; ref: FakeDocRef; data(): DocData | undefined; get(field: string): unknown }
interface FakeDocRef {
  id: string;
  path: string;
  get(): Promise<FakeDocSnap>;
  set(data: DocData, opts?: { merge?: boolean }): Promise<void>;
  update(data: DocData): Promise<void>;
  delete(): Promise<void>;
  /** Mirrors Admin SDK DocumentReference.create(): fails if the doc exists. */
  create(data: DocData): Promise<void>;
  collection(name: string): FakeCollectionRef;
  /** List direct child docs under this ref (anonymizeUser purge needs it). */
  listDocuments(): Promise<FakeDocRef[]>;
}
type OrderSpec = { field: string; dir: 'asc' | 'desc' };
type CursorValue = string | number | FakeDocSnap;

interface FakeQuery {
  where(field: string, op: string, value: unknown): FakeQuery;
  orderBy(field: string, dir?: 'asc' | 'desc'): FakeQuery;
  limit(n: number): FakeQuery;
  startAfter(...values: CursorValue[]): FakeQuery;
  get(): Promise<FakeQuerySnap>;
  count(): { get(): Promise<{ data(): { count: number } }> };
}
interface FakeCollectionRef extends FakeQuery {
  doc(id?: string): FakeDocRef;
  add(data: DocData): Promise<FakeDocRef>;
  listDocuments(): Promise<FakeDocRef[]>;
  path: string;
}
interface FakeQuerySnap {
  empty: boolean;
  size: number;
  docs: FakeDocSnap[];
  forEach(cb: (d: FakeDocSnap) => void): void;
}
interface FakeTxn {
  get(ref: FakeDocRef | FakeQuery): Promise<FakeDocSnap | FakeQuerySnap>;
  set(ref: FakeDocRef, data: DocData, opts?: { merge?: boolean }): FakeTxn;
  update(ref: FakeDocRef, data: DocData): FakeTxn;
  delete(ref: FakeDocRef): FakeTxn;
  create(ref: FakeDocRef, data: DocData): FakeTxn;
}
interface FakeBatch {
  set(ref: FakeDocRef, data: DocData, opts?: { merge?: boolean }): FakeBatch;
  update(ref: FakeDocRef, data: DocData): FakeBatch;
  delete(ref: FakeDocRef): FakeBatch;
  commit(): Promise<void>;
}

let autoCounter = 0;

export function createFakeFirestore(seed: Record<string, DocData> = {}): FakeFirestore {
  const store = new Map<string, DocData>();
  let failReadsMatch: string | null = null;
  for (const [k, v] of Object.entries(seed)) store.set(k, { ...v });

  function docRef(path: string): FakeDocRef {
    const id = path.split('/').pop()!;
    return {
      id,
      path,
      async get(): Promise<FakeDocSnap> {
        if (failReadsMatch !== null && path.includes(failReadsMatch)) {
          throw new Error(`fakeFirestore: forced read failure at ${path}`);
        }
        return snapOf(path);
      },
      async set(data, opts) {
        const base = store.get(path) ?? {};
        store.set(path, applyWrite(base, data, { merge: opts?.merge }));
      },
      async update(data) {
        if (!store.has(path)) {
          const e = new Error(`No document to update: ${path}`) as Error & { code: number };
          e.code = 5;
          throw e;
        }
        store.set(path, applyWrite(store.get(path)!, data, { merge: true }));
      },
      async delete() {
        store.delete(path);
      },
      async create(data) {
        if (store.has(path)) {
          const error = new Error(`Document already exists: ${path}`) as Error & { code: number };
          error.code = 6;
          throw error;
        }
        store.set(path, { ...data });
      },
      collection(name) {
        return collectionRef(`${path}/${name}`);
      },
      async listDocuments() {
        // Direct child docs of this ref: keys that extend `path/<id>` with
        // exactly ONE extra segment.
        const prefix = `${path}/`;
        const refs: FakeDocRef[] = [];
        for (const key of store.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (rest.includes('/')) continue; // nested subcollection, not a doc
          refs.push(docRef(key));
        }
        return refs;
      },
    };
  }

  function snapOf(path: string): FakeDocSnap {
    const data = store.get(path);
    const id = path.split('/').pop()!;
    return {
      id,
      exists: data !== undefined,
      ref: docRef(path),
      data: () => (data ? { ...data } : undefined),
      get: (field: string) => getField(data, field),
    };
  }

  function compareOrderField(a: FakeDocSnap, b: FakeDocSnap, o: OrderSpec): number {
    if (o.field === '__name__') {
      const c = Buffer.compare(Buffer.from(a.id), Buffer.from(b.id));
      return o.dir === 'desc' ? -c : c;
    }
    const av = getField(a.data(), o.field);
    const bv = getField(b.data(), o.field);
    if (av === bv) return 0;
    if (av === undefined) return o.dir === 'desc' ? 1 : -1;
    if (bv === undefined) return o.dir === 'desc' ? -1 : 1;
    const c = (av as number | string) < (bv as number | string)
      ? -1
      : (av as number | string) > (bv as number | string)
        ? 1
        : 0;
    return o.dir === 'desc' ? -c : c;
  }

  function runQuery(
    colPath: string,
    filters: Filter[],
    orders: OrderSpec[],
    lim: number | null,
    afterValues?: CursorValue[],
  ): FakeQuerySnap {
    const depth = colPath.split('/').length;
    let docs: FakeDocSnap[] = [];
    for (const [key, value] of store.entries()) {
      if (!key.startsWith(`${colPath}/`)) continue;
      // direct children only: one extra segment beyond the collection path.
      if (key.split('/').length !== depth + 1) continue;
      if (!filters.every((f) => passes(value, f))) continue;
      docs.push(snapOf(key));
    }
    if (orders.length > 0) {
      docs.sort((a, b) => {
        for (const o of orders) {
          const c = compareOrderField(a, b, o);
          if (c !== 0) return c;
        }
        return 0;
      });
    }
    if (afterValues !== undefined && afterValues.length > 0 && orders.length > 0) {
      const cursorVals: unknown[] =
        afterValues.length === 1 && isDocSnap(afterValues[0])
          ? orders.map((o) =>
              o.field === '__name__'
                ? (afterValues[0] as FakeDocSnap).id
                : getField((afterValues[0] as FakeDocSnap).data(), o.field),
            )
          : afterValues;
      const k = Math.min(cursorVals.length, orders.length);
      docs = docs.filter((d) => {
        for (let i = 0; i < k; i += 1) {
          const o = orders[i]!;
          const cv = cursorVals[i];
          let raw: number;
          if (o.field === '__name__') {
            raw = Buffer.compare(Buffer.from(d.id), Buffer.from(String(cv)));
          } else {
            const dv = getField(d.data(), o.field);
            if (typeof dv !== typeof cv) return false;
            raw =
              (dv as string | number) < (cv as string | number)
                ? -1
                : (dv as string | number) > (cv as string | number)
                  ? 1
                  : 0;
          }
          const directed = o.dir === 'desc' ? -raw : raw;
          if (directed > 0) return true;
          if (directed < 0) return false;
        }
        // All compared order fields tied → strictly exclusive cursor.
        return false;
      });
    }
    if (lim != null) docs = docs.slice(0, lim);
    return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
  }

  function query(
    colPath: string,
    filters: Filter[],
    orders: OrderSpec[],
    lim: number | null,
    afterValues?: CursorValue[],
  ): FakeQuery {
    return {
      where: (field, op, value) => query(colPath, [...filters, { field, op, value }], orders, lim, afterValues),
      orderBy: (field, dir = 'asc') => query(colPath, filters, [...orders, { field, dir }], lim, afterValues),
      limit: (n) => query(colPath, filters, orders, n, afterValues),
      startAfter: (...values) => {
        if (orders.length === 0) {
          throw new Error('fakeFirestore: startAfter requires orderBy');
        }
        return query(colPath, filters, orders, lim, values);
      },
      get: async () => {
        if (failReadsMatch !== null && colPath.includes(failReadsMatch)) {
          throw new Error(`fakeFirestore: forced read failure at ${colPath}`);
        }
        return runQuery(colPath, filters, orders, lim, afterValues);
      },
      count: () => ({
        get: async () => ({ data: () => ({ count: runQuery(colPath, filters, [], null).size }) }),
      }),
    };
  }

  function collectionRef(colPath: string): FakeCollectionRef {
    const q = query(colPath, [], [], null);
    return {
      ...q,
      path: colPath,
      doc(id?: string) {
        const realId = id ?? `auto_${(autoCounter++).toString(36)}`;
        return docRef(`${colPath}/${realId}`);
      },
      async add(data) {
        const id = `auto_${(autoCounter++).toString(36)}`;
        const path = `${colPath}/${id}`;
        store.set(path, { ...data });
        return docRef(path);
      },
      async listDocuments() {
        // Direct child docs of this collection: keys that extend
        // `colPath/<id>` with exactly ONE extra segment.
        const prefix = `${colPath}/`;
        const refs: FakeDocRef[] = [];
        for (const key of store.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (rest.includes('/')) continue; // nested subcollection, not a doc
          refs.push(docRef(key));
        }
        return refs;
      },
    };
  }

  const txn: FakeTxn = {
    async get(ref) {
      if ('get' in ref && 'path' in ref) return (ref as FakeDocRef).get();
      return (ref as FakeQuery).get();
    },
    set(ref, data, opts) {
      const base = store.get(ref.path) ?? {};
      store.set(ref.path, applyWrite(base, data, { merge: opts?.merge }));
      return txn;
    },
    update(ref, data) {
      store.set(ref.path, applyWrite(store.get(ref.path) ?? {}, data, { merge: true }));
      return txn;
    },
    delete(ref) {
      store.delete(ref.path);
      return txn;
    },
    create(ref, data) {
      if (store.has(ref.path)) {
        const error = new Error(`Document already exists: ${ref.path}`) as Error & { code: number };
        error.code = 6;
        throw error;
      }
      store.set(ref.path, { ...data });
      return txn;
    },
  };

  return {
    collection: (path) => collectionRef(path),
    doc: (path) => docRef(path),
    collectionGroup: (name) => {
      // Collection-group query: matches every collection whose LAST segment
      // equals `name`, across all documents at any depth (anonymizeUser
      // scrubs safety_posts across projects via collectionGroup).
      const filters: Filter[] = [];
      let order: { field: string; dir: string } | null = null;
      let lim: number | null = null;
      const run = () => {
        let docs: FakeDocSnap[] = [];
        for (const [key, value] of store.entries()) {
          const segments = key.split('/');
          // Firestore doc keys ALWAYS alternate collection/doc → even count
          // ('commute_sessions/sess1' = 2, 'projects/p1/safety_posts/post1'
          // = 4). Odd counts are collection paths / partial keys.
          if (segments.length % 2 !== 0) continue;
          if (segments[segments.length - 2] !== name) continue;
          let ok = true;
          for (const f of filters) {
            if (!passes(value, f)) { ok = false; break; }
          }
          if (!ok) continue;
          docs.push(snapOf(key));
        }
        const ord = order;
        if (ord) {
          docs.sort((a, b) => {
            const av = a.get(ord.field);
            const bv = b.get(ord.field);
            if (av === bv) return 0;
            const gt = (av ?? 0) > (bv ?? 0);
            return ord.dir === 'asc' ? (gt ? 1 : -1) : (gt ? -1 : 1);
          });
        }
        if (lim !== null) docs = docs.slice(0, lim);
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach: (cb: (d: FakeDocSnap) => void) => docs.forEach(cb),
        };
      };
      const groupQ = () => ({
        where: (field: string, op: string, value: unknown) => {
          filters.push({ field, op, value });
          return groupQ();
        },
        orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') => {
          order = { field, dir };
          return groupQ();
        },
        limit: (n: number) => {
          lim = n;
          return groupQ();
        },
        startAfter: () => {
          throw new Error('fakeFirestore: collection-group cursors are not supported');
        },
        get: async () => run(),
        count: () => ({ get: async () => ({ data: () => ({ count: run().size }) }) }),
      });
      return groupQ();
    },
    _failReads(pathSubstring = '') {
      failReadsMatch = pathSubstring;
    },
    async getAll(...refs) {
      return refs.map((r) => snapOf(r.path));
    },
    async runTransaction(fn) {
      return fn(txn);
    },
    batch() {
      const ops: Array<() => void> = [];
      const b: FakeBatch = {
        set(ref, data, opts) { ops.push(() => { store.set(ref.path, applyWrite(store.get(ref.path) ?? {}, data, { merge: opts?.merge })); }); return b; },
        update(ref, data) { ops.push(() => { store.set(ref.path, applyWrite(store.get(ref.path) ?? {}, data, { merge: true })); }); return b; },
        delete(ref) { ops.push(() => { store.delete(ref.path); }); return b; },
        async commit() { ops.forEach((op) => op()); },
      };
      return b;
    },
    _seed(path, data) { store.set(path, { ...data }); },
    _dump() { return Object.fromEntries(store.entries()); },
    _store: store,
  };
}

/**
 * Build the `vi.mock('firebase-admin', ...)` factory return value. Pass a
 * getter so the db can be (re)assigned in beforeEach while the module mock is
 * created once at import time.
 */
export function adminMock(getDb: () => FakeFirestore, authImpl?: unknown) {
  const firestoreFn = Object.assign(() => getDb(), {
    FieldValue,
    Timestamp,
    FieldPath: { documentId: () => '__name__' },
  });
  const adminObj = {
    firestore: firestoreFn,
    apps: [{ name: '[DEFAULT]' }],
    app: () => ({ name: '[DEFAULT]' }),
    initializeApp: () => ({ name: '[DEFAULT]' }),
    credential: { cert: () => ({}), applicationDefault: () => ({}) },
    auth: () => authImpl ?? { verifyIdToken: async () => ({ uid: 'test' }), getUser: async () => ({ uid: 'test' }) },
  };
  return { __esModule: true, default: adminObj, ...adminObj };
}
