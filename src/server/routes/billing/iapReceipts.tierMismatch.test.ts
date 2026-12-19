// Integration tests for `assertSkuMatchesTier` coherence check in
// `src/server/routes/billing/iapReceipts.ts` (ticket 3c3aa66d-73fe-8102-b3f3-eb29a86648ba).

import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  validateGooglePlaySubscription: vi.fn(),
  validateAppleTransaction: vi.fn(),
  addAttempt: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('../../middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user?: { uid: string } }).user = { uid: 'user-iap-1' };
    next();
  },
}));

vi.mock('../../../services/billing/googlePlayValidator.js', () => ({
  validateGooglePlaySubscription: (...args: unknown[]) =>
    mocks.validateGooglePlaySubscription(...args),
}));

vi.mock('../../../services/billing/appleTransactionValidator.js', () => ({
  validateAppleTransaction: (...args: unknown[]) =>
    mocks.validateAppleTransaction(...args),
}));

vi.mock('./shared.js', () => ({
  sentryCapture: vi.fn(),
}));

vi.mock('../../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => 'SERVER_TS' },
  getFirestore: () => ({
    collection: (name: string) => {
      if (name === 'iap_receipt_attempts') {
        return { add: (...args: unknown[]) => mocks.addAttempt(...args) };
      }
      if (name === 'users') {
        return {
          doc: (uid: string) => ({
            update: (data: Record<string, unknown>) => mocks.updateUser(uid, data),
          }),
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  }),
}));

import { registerIapReceiptRoutes } from './iapReceipts.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerIapReceiptRoutes(router);
  app.use('/api/billing', router);
  return app;
}

describe('iapReceipts — assertSkuMatchesTier coherence check', () => {
  const futureExpiryMs = Date.now() + 30 * 24 * 60 * 60 * 1000;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.addAttempt.mockResolvedValue({ id: 'attempt-1' });
    mocks.updateUser.mockResolvedValue(undefined);
    mocks.validateGooglePlaySubscription.mockResolvedValue({
      ok: true,
      productId: 'praeventio_plata_monthly',
      expiryMs: futureExpiryMs,
      regionCode: 'CL',
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    });
    mocks.validateAppleTransaction.mockResolvedValue({
      ok: true,
      productId: 'praeventio_plata_monthly',
      expiryMs: futureExpiryMs,
      environment: 'Production',
      originalTransactionId: 'orig-tx-1',
      payload: { appAccountToken: 'tok-1' },
    });
  });

  describe('POST /api/billing/google-play/validate-receipt', () => {
    it('rejects with 400 tier_mismatch, logs attempt, and does NOT grant when tierId conflicts with productId', async () => {
      const res = await request(makeApp())
        .post('/api/billing/google-play/validate-receipt')
        .send({
          productId: 'praeventio_plata_monthly',
          tierId: 'oro',
          receiptId: 'gp-token-1',
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'tier_mismatch' });
      expect(mocks.updateUser).not.toHaveBeenCalled();
      expect(mocks.addAttempt).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google-play',
          productId: 'praeventio_plata_monthly',
          tierId: 'oro',
          outcome: 'rejected',
          reason: 'tier_mismatch',
        }),
      );
    });

    it('grants subscription when tierId is omitted (backwards-compatible)', async () => {
      const res = await request(makeApp())
        .post('/api/billing/google-play/validate-receipt')
        .send({
          productId: 'praeventio_plata_monthly',
          receiptId: 'gp-token-2',
        });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(mocks.updateUser).toHaveBeenCalledWith(
        'user-iap-1',
        expect.objectContaining({ 'subscription.planId': 'plata' }),
      );
    });

    it('grants subscription when tierId matches productId', async () => {
      const res = await request(makeApp())
        .post('/api/billing/google-play/validate-receipt')
        .send({
          productId: 'praeventio_plata_monthly',
          tierId: 'plata',
          receiptId: 'gp-token-3',
        });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(mocks.updateUser).toHaveBeenCalledWith(
        'user-iap-1',
        expect.objectContaining({ 'subscription.planId': 'plata' }),
      );
    });
  });

  describe('POST /api/billing/app-store/validate-receipt', () => {
    it('rejects with 400 tier_mismatch, logs attempt, and does NOT grant when tierId conflicts with productId', async () => {
      const res = await request(makeApp())
        .post('/api/billing/app-store/validate-receipt')
        .send({
          productId: 'praeventio_plata_monthly',
          tierId: 'oro',
          receiptId: 'apple-tx-1',
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'tier_mismatch' });
      expect(mocks.updateUser).not.toHaveBeenCalled();
      expect(mocks.addAttempt).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'app-store',
          productId: 'praeventio_plata_monthly',
          tierId: 'oro',
          outcome: 'rejected',
          reason: 'tier_mismatch',
        }),
      );
    });

    it('grants subscription when tierId is omitted (backwards-compatible)', async () => {
      const res = await request(makeApp())
        .post('/api/billing/app-store/validate-receipt')
        .send({
          productId: 'praeventio_plata_monthly',
          receiptId: 'apple-tx-2',
        });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(mocks.updateUser).toHaveBeenCalledWith(
        'user-iap-1',
        expect.objectContaining({ 'subscription.planId': 'plata' }),
      );
    });

    it('grants subscription when tierId matches productId', async () => {
      const res = await request(makeApp())
        .post('/api/billing/app-store/validate-receipt')
        .send({
          productId: 'praeventio_plata_monthly',
          tierId: 'plata',
          receiptId: 'apple-tx-3',
        });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(mocks.updateUser).toHaveBeenCalledWith(
        'user-iap-1',
        expect.objectContaining({ 'subscription.planId': 'plata' }),
      );
    });
  });
});
