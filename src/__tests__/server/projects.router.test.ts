// Real-router supertest for project membership/invitation authorization —
// a privilege + IDOR surface (who can invite/list/remove/cancel). Mounted via
// fakeFirestore + a controllable Auth mock. Bug-hunting: creator-only gates,
// self-vs-other removal, un-removable creator, cross-project invite IDOR.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  roles: {} as Record<string, string | undefined>,
  emailToUid: {} as Record<string, string>,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  const auth = {
    getUser: async (uid: string) => ({
      uid, customClaims: { role: H.roles[uid] }, displayName: `User ${uid}`, email: `${uid}@x.cl`, photoURL: null,
    }),
    getUserByEmail: async (email: string) => {
      const uid = H.emailToUid[email];
      if (!uid) throw new Error('auth/user-not-found');
      return { uid, email, displayName: `User ${uid}` };
    },
  };
  return adminMock(() => H.db!, auth);
});
vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    (req as Request & { user: { uid: string } }).user = { uid };
    next();
  },
}));
vi.mock('resend', () => ({ Resend: class { emails = { send: vi.fn(async () => ({ id: 'e' })) }; } }));
vi.mock('../../services/email/resendService.js', () => ({ EmailService: { fromEnv: () => null } }));
vi.mock('../../services/email/templates.js', () => ({ projectInvitationTemplate: () => '<html>' }));
vi.mock('../../services/analytics/serverAdapter.js', () => ({ serverAnalytics: { track: vi.fn(async () => {}) } }));
vi.mock('../../services/observability/index.js', () => ({ getErrorTracker: () => ({ captureException: vi.fn() }) }));
vi.mock('../../utils/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import projectsRouter from '../../server/routes/projects.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectsRouter);
  return app;
}
const as = (uid: string) => ({ 'x-test-uid': uid });

beforeEach(() => {
  H.roles = { creator1: 'operario', admin1: 'admin', member1: 'operario', stranger: 'operario' };
  H.emailToUid = {};
  H.db = createFakeFirestore();
  H.db._seed('projects/p1', {
    name: 'Obra Norte', createdBy: 'creator1',
    members: ['creator1', 'member1'], memberRoles: { creator1: 'gerente', member1: 'operario' },
  });
});

describe('POST /:id/invite', () => {
  it('404 when the project is missing', async () => {
    const res = await request(buildApp()).post('/api/projects/nope/invite').set(as('creator1')).send({ invitedEmail: 'a@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(404);
  });

  it('400 when fields are missing', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('creator1')).send({ invitedEmail: 'a@x.cl' });
    expect(res.status).toBe(400);
  });

  it('403 when a non-creator non-admin tries to invite', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('stranger')).send({ invitedEmail: 'a@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(403);
  });

  it('200 when the creator invites a new email (writes a pending invitation + token)', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('creator1')).send({ invitedEmail: 'nuevo@x.cl', invitedRole: 'supervisor' });
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^[a-f0-9]{64}$/);
    const inviteKeys = [...H.db!._store.keys()].filter((k) => k.startsWith('invitations/'));
    expect(inviteKeys.length).toBe(1);
  });

  it('200 when a per-project gerente member (non-creator) invites', async () => {
    // gerenteMember belongs to p1 with a `gerente` per-project role.
    H.db!._seed('projects/p1', {
      name: 'Obra Norte', createdBy: 'creator1',
      members: ['creator1', 'gerenteMember'], memberRoles: { creator1: 'gerente', gerenteMember: 'gerente' },
    });
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('gerenteMember')).send({ invitedEmail: 'nuevo@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(200);
  });

  it('403 — a GLOBAL admin who is NOT a member of this project cannot invite (B17 cross-project IDOR)', async () => {
    // admin1 carries a global `admin` custom claim but is not in p1.members.
    // Under the per-project model the global claim grants nothing here.
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('admin1')).send({ invitedEmail: 'nuevo@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(403);
  });

  it('403 — a member WITHOUT a management role cannot invite', async () => {
    // member1 is a member but their per-project role is `operario`.
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('member1')).send({ invitedEmail: 'nuevo@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(403);
  });

  it('409 when the invited email already belongs to a member', async () => {
    H.emailToUid['member@x.cl'] = 'member1';
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('creator1')).send({ invitedEmail: 'member@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(409);
  });

  it('409 when a pending invitation already exists for that email', async () => {
    H.db!._seed('invitations/i1', { projectId: 'p1', invitedEmail: 'dup@x.cl', status: 'pending' });
    const res = await request(buildApp()).post('/api/projects/p1/invite').set(as('creator1')).send({ invitedEmail: 'dup@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(409);
  });

  // Audit-2026-12-22: idempotencyKey() wiring on POST /:id/invite.
  it('without Idempotency-Key header passes through without writing idempotency cache', async () => {
    const res = await request(buildApp())
      .post('/api/projects/p1/invite')
      .set(as('creator1'))
      .send({ invitedEmail: 'sin-key@x.cl', invitedRole: 'operario' });
    expect(res.status).toBe(200);
    const cacheKeys = [...H.db!._store.keys()].filter((k) => k.startsWith('system_idempotency_cache/'));
    expect(cacheKeys).toHaveLength(0);
  });

  it('with same Idempotency-Key replays cached 200 invitation and creates exactly ONE doc', async () => {
    const app = buildApp();
    const payload = { invitedEmail: 'idem@x.cl', invitedRole: 'supervisor' };

    const r1 = await request(app)
      .post('/api/projects/p1/invite')
      .set(as('creator1'))
      .set('Idempotency-Key', 'invite-key-1')
      .send(payload);
    expect(r1.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));

    const r2 = await request(app)
      .post('/api/projects/p1/invite')
      .set(as('creator1'))
      .set('Idempotency-Key', 'invite-key-1')
      .send(payload);
    expect(r2.status).toBe(200);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r2.body).toEqual(r1.body);

    const inviteKeys = [...H.db!._store.keys()].filter((k) => k.startsWith('invitations/'));
    expect(inviteKeys).toHaveLength(1);
  });

  it('with same Idempotency-Key and different body returns 422', async () => {
    const app = buildApp();
    const r1 = await request(app)
      .post('/api/projects/p1/invite')
      .set(as('creator1'))
      .set('Idempotency-Key', 'invite-key-mismatch')
      .send({ invitedEmail: 'uno@x.cl', invitedRole: 'operario' });
    expect(r1.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));

    const r2 = await request(app)
      .post('/api/projects/p1/invite')
      .set(as('creator1'))
      .set('Idempotency-Key', 'invite-key-mismatch')
      .send({ invitedEmail: 'dos@x.cl', invitedRole: 'operario' });
    expect(r2.status).toBe(422);
    expect(r2.body.error).toBe('idempotency_key_reused_with_different_params');
  });
});

describe('GET /:id/members', () => {
  it('403 for a non-member non-admin', async () => {
    expect((await request(buildApp()).get('/api/projects/p1/members').set(as('stranger'))).status).toBe(403);
  });

  it('200 for a member — returns members + pending invitations', async () => {
    H.db!._seed('invitations/i1', { projectId: 'p1', invitedEmail: 'p@x.cl', invitedRole: 'operario', status: 'pending' });
    const res = await request(buildApp()).get('/api/projects/p1/members').set(as('member1'));
    expect(res.status).toBe(200);
    expect(res.body.members).toHaveLength(2);
    expect(res.body.members.find((m: { uid: string }) => m.uid === 'creator1').isCreator).toBe(true);
    expect(res.body.pendingInvitations).toHaveLength(1);
  });
});

describe('DELETE /:id/members/:uid', () => {
  it('403 when a member tries to remove ANOTHER member', async () => {
    // member1 removing creator1 is also blocked, but test the generic case:
    H.db!._seed('projects/p1', { name: 'Obra', createdBy: 'creator1', members: ['creator1', 'member1', 'member2'], memberRoles: {} });
    const res = await request(buildApp()).delete('/api/projects/p1/members/member2').set(as('member1'));
    expect(res.status).toBe(403);
  });

  it('400 cannot remove the project creator', async () => {
    const res = await request(buildApp()).delete('/api/projects/p1/members/creator1').set(as('creator1'));
    expect(res.status).toBe(400);
  });

  it('200 creator removes a member (arrayRemove + role cleanup)', async () => {
    const res = await request(buildApp()).delete('/api/projects/p1/members/member1').set(as('creator1'));
    expect(res.status).toBe(200);
    const proj = H.db!._dump()['projects/p1'] as { members: string[]; memberRoles: Record<string, string> };
    expect(proj.members).not.toContain('member1');
    expect(proj.memberRoles.member1).toBeUndefined();
  });

  it('200 a member may remove THEMSELVES (self-leave)', async () => {
    const res = await request(buildApp()).delete('/api/projects/p1/members/member1').set(as('member1'));
    expect(res.status).toBe(200);
    expect((H.db!._dump()['projects/p1'] as { members: string[] }).members).not.toContain('member1');
  });

  it('200 a per-project gerente member removes another member', async () => {
    H.db!._seed('projects/p1', {
      name: 'Obra', createdBy: 'creator1',
      members: ['creator1', 'gerenteMember', 'member2'],
      memberRoles: { gerenteMember: 'gerente', member2: 'operario' },
    });
    const res = await request(buildApp()).delete('/api/projects/p1/members/member2').set(as('gerenteMember'));
    expect(res.status).toBe(200);
    expect((H.db!._dump()['projects/p1'] as { members: string[] }).members).not.toContain('member2');
  });

  it('403 a GLOBAL admin who is NOT a member cannot remove (B17 cross-project IDOR)', async () => {
    const res = await request(buildApp()).delete('/api/projects/p1/members/member1').set(as('admin1'));
    expect(res.status).toBe(403);
  });
});

describe('DELETE /:id/invite (cancel)', () => {
  it('403 for a non-creator non-admin', async () => {
    H.db!._seed('invitations/i1', { projectId: 'p1', status: 'pending' });
    const res = await request(buildApp()).delete('/api/projects/p1/invite').set(as('stranger')).send({ inviteId: 'i1' });
    expect(res.status).toBe(403);
  });

  it('403 IDOR — cannot cancel an invitation belonging to another project', async () => {
    H.db!._seed('invitations/other', { projectId: 'OTHER_PROJECT', status: 'pending' });
    const res = await request(buildApp()).delete('/api/projects/p1/invite').set(as('creator1')).send({ inviteId: 'other' });
    expect(res.status).toBe(403);
    expect(H.db!._store.has('invitations/other')).toBe(true); // not deleted
  });

  it('200 creator cancels a pending invitation', async () => {
    H.db!._seed('invitations/i1', { projectId: 'p1', status: 'pending' });
    const res = await request(buildApp()).delete('/api/projects/p1/invite').set(as('creator1')).send({ inviteId: 'i1' });
    expect(res.status).toBe(200);
    expect(H.db!._store.has('invitations/i1')).toBe(false);
  });
});

// POST / (create) — the server-side creation path that closes the audit-log
// gap: the Projects page used to addDoc straight from the client (identity
// held by rules, but NO audit_logs row — CLAUDE.md #3). The endpoint stamps
// createdBy/tenantId/members from the verified token and audits the create.
describe('POST / (create project)', () => {
  const validBody = {
    name: 'Obra Sur',
    description: 'Edificio habitacional',
    location: 'Rancagua',
    industry: 'Construcción',
    startDate: '2026-07-06',
    riskLevel: 'Medio',
    status: 'active',
  };

  const auditRows = () =>
    [...H.db!._store.entries()]
      .filter(([k]) => k.startsWith('audit_logs/'))
      .map(([, v]) => v as Record<string, any>);

  it('401 without a token', async () => {
    const res = await request(buildApp()).post('/api/projects').send(validBody);
    expect(res.status).toBe(401);
  });

  it('400 when name is missing/empty', async () => {
    const res = await request(buildApp()).post('/api/projects').set(as('u1')).send({ ...validBody, name: '' });
    expect(res.status).toBe(400);
  });

  it('400 on an invalid status', async () => {
    const res = await request(buildApp()).post('/api/projects').set(as('u1')).send({ ...validBody, status: 'hacked' });
    expect(res.status).toBe(400);
  });

  it('200 creates the project with server-stamped identity + audit row', async () => {
    const res = await request(buildApp()).post('/api/projects').set(as('u1')).send(validBody);
    expect(res.status).toBe(200);
    const projectId = res.body.projectId as string;
    expect(typeof projectId === 'string' && projectId.length > 0).toBe(true);

    const doc = H.db!._store.get(`projects/${projectId}`) as Record<string, any>;
    expect(doc).toBeTruthy();
    expect(doc.name).toBe('Obra Sur');
    expect(doc.createdBy).toBe('u1'); // from the verified token
    expect(doc.tenantId).toBe('u1'); // single-tenant-per-user
    expect(doc.members).toEqual(['u1']);
    expect(typeof doc.createdAt === 'string' && doc.createdAt.length > 0).toBe(true);

    const audit = auditRows().find((r) => r.action === 'projects.create');
    expect(audit, 'a projects.create audit row must exist').toBeTruthy();
    expect(audit!.userId).toBe('u1'); // stamped by auditServerEvent from the token
    expect(audit!.details?.projectId).toBe(projectId);
  });

  // [P0][pagos] Scale-cap enforcement. The free plan allows 1 active project;
  // with TIER_GATE_ENFORCE=true a second create must hard-block (402) BEFORE
  // any write — the previous behavior logged `tier_gate_would_block` and
  // created the project anyway (entitlement leak: free callers kept opening
  // projects while paying nothing).
  it('402 when TIER_GATE_ENFORCE=true and the free plan is at its projects cap', async () => {
    process.env.TIER_GATE_ENFORCE = 'true';
    // u1 is a free user (no subscription doc) with one active project →
    // cap = 1, current = 1 → this create projects 2 → blocked.
    H.db!._seed('projects/existing-1', {
      name: 'Ya tengo uno',
      createdBy: 'u1',
      tenantId: 'u1',
      members: ['u1'],
      status: 'active',
    });
    const res = await request(buildApp()).post('/api/projects').set(as('u1')).send(validBody);
    expect(res.status).toBe(402);
    expect((res.body as Record<string, unknown>).error).toBe('plan_limit_reached');
    // Nothing was written.
    const created = Object.keys(H.db!._store).filter((k) => k.startsWith('projects/') && k !== 'projects/existing-1');
    expect(created).toHaveLength(0);
    delete process.env.TIER_GATE_ENFORCE;
  });

  it('200 REPORT-ONLY (flag off) still creates past the cap (legacy rollout)', async () => {
    delete process.env.TIER_GATE_ENFORCE;
    H.db!._seed('projects/existing-1', {
      name: 'Ya tengo uno',
      createdBy: 'u1',
      tenantId: 'u1',
      members: ['u1'],
      status: 'active',
    });
    const res = await request(buildApp()).post('/api/projects').set(as('u1')).send(validBody);
    expect(res.status).toBe(200);
  });

  it('200 ignores client-supplied identity fields (createdBy/tenantId/members spoof)', async () => {
    const res = await request(buildApp())
      .post('/api/projects')
      .set(as('u1'))
      .send({ ...validBody, createdBy: 'evil', tenantId: 'other-tenant', members: ['evil', 'u1'] });
    expect(res.status).toBe(200);
    const doc = H.db!._store.get(`projects/${res.body.projectId}`) as Record<string, any>;
    expect(doc.createdBy).toBe('u1');
    expect(doc.tenantId).toBe('u1');
    expect(doc.members).toEqual(['u1']);
  });

  // Audit-2026-12-23 (multi-line .add() sweep): idempotencyKey() wiring on POST /.
  it('without Idempotency-Key header passes through without writing idempotency cache', async () => {
    const res = await request(buildApp())
      .post('/api/projects')
      .set(as('u1'))
      .send(validBody);
    expect(res.status).toBe(200);
    const cacheKeys = [...H.db!._store.keys()].filter((k) => k.startsWith('system_idempotency_cache/'));
    expect(cacheKeys).toHaveLength(0);
  });

  it('with same Idempotency-Key replays cached 200 and creates exactly ONE project', async () => {
    const app = buildApp();
    const r1 = await request(app)
      .post('/api/projects')
      .set(as('u1'))
      .set('Idempotency-Key', 'proj-create-key-1')
      .send(validBody);
    expect(r1.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));

    const r2 = await request(app)
      .post('/api/projects')
      .set(as('u1'))
      .set('Idempotency-Key', 'proj-create-key-1')
      .send(validBody);
    expect(r2.status).toBe(200);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r2.body).toEqual(r1.body);

    const createdProjects = [...H.db!._store.keys()].filter(
      (k) => k.startsWith('projects/') && k !== 'projects/p1',
    );
    expect(createdProjects).toHaveLength(1);
  });
});

// POST /:id/workers/:workerId/archive — Bloque E1. A worker record is legally
// retained evidence (personnel records, DS44/Ley 16.744): it is NEVER
// hard-deleted from the client. Removing a worker from a project ARCHIVES the
// record server-side (archived:true, server-stamped) with an audit row; the
// worker's portable history lives on their user account. Account-level erasure
// (Ley 21.719/GDPR) is a separate flow (accountRouter), not this endpoint.
describe('POST /:id/workers/:workerId/archive', () => {
  const auditRows = () =>
    [...H.db!._store.entries()]
      .filter(([k]) => k.startsWith('audit_logs/'))
      .map(([, v]) => v as Record<string, any>);

  beforeEach(() => {
    H.db!._seed('projects/p1/workers/w1', { id: 'w1', name: 'Juan Pérez', role: 'operario' });
  });

  it('401 without a token', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/workers/w1/archive');
    expect(res.status).toBe(401);
  });

  it('404 when the project is missing', async () => {
    const res = await request(buildApp()).post('/api/projects/nope/workers/w1/archive').set(as('creator1'));
    expect(res.status).toBe(404);
  });

  it('403 when a non-manager member archives', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/workers/w1/archive').set(as('member1'));
    expect(res.status).toBe(403);
  });

  it('404 when the worker doc is missing', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/workers/ghost/archive').set(as('creator1'));
    expect(res.status).toBe(404);
  });

  it('200 SOFT-archives with server-stamped identity + audit — the doc is NEVER destroyed', async () => {
    const res = await request(buildApp()).post('/api/projects/p1/workers/w1/archive').set(as('creator1'));
    expect(res.status).toBe(200);
    // Legal retention: the worker doc still exists, only flagged archived.
    const worker = H.db!._store.get('projects/p1/workers/w1') as Record<string, any>;
    expect(worker, 'the worker record must be retained, never deleted').toBeTruthy();
    expect(worker.name).toBe('Juan Pérez');
    expect(worker.archived).toBe(true);
    expect(worker.archivedBy).toBe('creator1'); // stamped from the verified token
    expect(worker.archivedAt).toBeTruthy();
    const audit = auditRows().find((r) => r.action === 'workers.archive');
    expect(audit, 'a workers.archive audit row must exist').toBeTruthy();
    expect(audit!.userId).toBe('creator1');
    expect(audit!.details?.workerId).toBe('w1');
  });

  it('200 ignores a client-supplied archived:false / archivedBy spoof', async () => {
    const res = await request(buildApp())
      .post('/api/projects/p1/workers/w1/archive')
      .set(as('creator1'))
      .send({ archived: false, archivedBy: 'evil' });
    expect(res.status).toBe(200);
    const worker = H.db!._store.get('projects/p1/workers/w1') as Record<string, any>;
    expect(worker.archived).toBe(true);
    expect(worker.archivedBy).toBe('creator1');
  });
});
