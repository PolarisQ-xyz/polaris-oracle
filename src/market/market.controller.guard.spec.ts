import { GUARDS_METADATA } from '@nestjs/common/constants';
import { MarketController } from './market.controller';
import { AdminGuard } from './admin.guard';

/**
 * A route handler silently losing its `@UseGuards(AdminGuard)` decorator in
 * a refactor is exactly the kind of regression that won't show up as a
 * failing request in dev (it'll just work, minus the auth check) — assert
 * on the metadata directly so it's a test failure instead.
 */
describe('MarketController — admin routes stay guarded', () => {
  const adminRoutes = ['create', 'runFactory', 'watch', 'settle', 'cancel'] as const;
  const publicRoutes = ['list', 'get', 'state', 'position', 'price', 'fee', 'fundFaucet'] as const;

  it.each(adminRoutes)('%s carries AdminGuard', (method) => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, MarketController.prototype[method]) ?? [];
    expect(guards).toContain(AdminGuard);
  });

  it.each(publicRoutes)('%s does not require AdminGuard', (method) => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, MarketController.prototype[method]) ?? [];
    expect(guards).not.toContain(AdminGuard);
  });
});

/**
 * Issue #305: admin settle/cancel used to always record `result: 'ok'` and
 * return 200 even when the underlying operation failed, because
 * `trySettle`/`tryCancel` swallowed errors. These tests pin the controller
 * contract: the audit row reflects the real outcome, failures don't look
 * like plain successes, and `retryPending` surfaces per-market errors.
 */
describe('MarketController — admin settle/cancel/retry outcomes (#305)', () => {
  type Outcome = 'settled' | 'cancelled' | 'failed' | 'skipped';

  interface TriggerResult {
    outcome: Outcome;
    market: { id: string; status: string; lastError?: string | null };
    lastError?: string | null;
  }

  interface RetryResult {
    id: string;
    outcome: 'ok' | 'error';
    error?: string | null;
  }

  const makeMarket = (id: string, status: string, lastError: string | null = null) => ({
    id,
    status,
    lastError,
  });

  const makeController = (overrides: {
    triggerSettle?: jest.Mock;
    triggerCancel?: jest.Mock;
    retryPending?: jest.Mock;
  }) => {
    const service = {
      triggerSettle: overrides.triggerSettle ?? jest.fn(),
      triggerCancel: overrides.triggerCancel ?? jest.fn(),
      retryPending: overrides.retryPending ?? jest.fn(),
    };
    const audit = { recordAdminAction: jest.fn().mockResolvedValue(undefined) };
    const controller = new MarketController(service as any, audit as any);
    return { controller, service, audit };
  };

  const adminReq = { user: { id: 'admin-1', address: 'GADMIN' } } as any;

  describe('POST /markets/:id/settle', () => {
    it('records result "ok" and returns 200 when the settle succeeds', async () => {
      const triggerSettle = jest.fn().mockResolvedValue({
        outcome: 'settled',
        market: makeMarket('m1', 'settled'),
        lastError: null,
      } satisfies TriggerResult);
      const { controller, audit } = makeController({ triggerSettle });

      const res = await controller.settle('m1', adminReq);

      expect(triggerSettle).toHaveBeenCalledWith('m1');
      expect(audit.recordAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'settle', marketId: 'm1', result: 'ok' }),
      );
      expect(res).toEqual(expect.objectContaining({ ok: true }));
      expect((res as any).market).toEqual(expect.objectContaining({ id: 'm1', status: 'settled' }));
    });

    it('records the real failure outcome (not "ok") and does not return a plain success', async () => {
      const triggerSettle = jest.fn().mockResolvedValue({
        outcome: 'failed',
        market: makeMarket('m1', 'pending', 'oracle timeout'),
        lastError: 'oracle timeout',
      } satisfies TriggerResult);
      const { controller, audit } = makeController({ triggerSettle });

      let thrown: any;
      let res: any;
      try {
        res = await controller.settle('m1', adminReq);
      } catch (err) {
        thrown = err;
      }

      // Either a 502 is thrown or a 200 with ok: false is returned — never a
      // plain success that reads as "settled".
      if (thrown) {
        expect(thrown.getStatus?.() ?? thrown.status).toBe(502);
      } else {
        expect(res.ok).toBe(false);
      }

      const auditCall = audit.recordAdminAction.mock.calls[0]?.[0];
      expect(auditCall).toBeDefined();
      expect(auditCall.result).not.toBe('ok');
      expect(auditCall.result).toBe('failed');
      expect(auditCall.lastError ?? auditCall.error).toBe('oracle timeout');
    });

    it('treats a "skipped" outcome as a non-success and records it faithfully', async () => {
      const triggerSettle = jest.fn().mockResolvedValue({
        outcome: 'skipped',
        market: makeMarket('m1', 'settled'),
        lastError: null,
      } satisfies TriggerResult);
      const { controller, audit } = makeController({ triggerSettle });

      let thrown: any;
      let res: any;
      try {
        res = await controller.settle('m1', adminReq);
      } catch (err) {
        thrown = err;
      }

      if (thrown) {
        expect(thrown.getStatus?.() ?? thrown.status).toBe(502);
      } else {
        expect(res.ok).toBe(false);
      }

      const auditCall = audit.recordAdminAction.mock.calls[0]?.[0];
      expect(auditCall.result).toBe('skipped');
    });
  });

  describe('POST /markets/:id/cancel', () => {
    it('records result "ok" and returns 200 when the cancel succeeds', async () => {
      const triggerCancel = jest.fn().mockResolvedValue({
        outcome: 'cancelled',
        market: makeMarket('m2', 'cancelled'),
        lastError: null,
      } satisfies TriggerResult);
      const { controller, audit } = makeController({ triggerCancel });

      const res = await controller.cancel('m2', adminReq);

      expect(triggerCancel).toHaveBeenCalledWith('m2');
      expect(audit.recordAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'cancel', marketId: 'm2', result: 'ok' }),
      );
      expect(res).toEqual(expect.objectContaining({ ok: true }));
      expect((res as any).market).toEqual(expect.objectContaining({ id: 'm2', status: 'cancelled' }));
    });

    it('records the real failure outcome (not "ok") and does not return a plain success', async () => {
      const triggerCancel = jest.fn().mockResolvedValue({
        outcome: 'failed',
        market: makeMarket('m2', 'pending', 'refund tx reverted'),
        lastError: 'refund tx reverted',
      } satisfies TriggerResult);
      const { controller, audit } = makeController({ triggerCancel });

      let thrown: any;
      let res: any;
      try {
        res = await controller.cancel('m2', adminReq);
      } catch (err) {
        thrown = err;
      }

      if (thrown) {
        expect(thrown.getStatus?.() ?? thrown.status).toBe(502);
      } else {
        expect(res.ok).toBe(false);
      }

      const auditCall = audit.recordAdminAction.mock.calls[0]?.[0];
      expect(auditCall).toBeDefined();
      expect(auditCall.result).not.toBe('ok');
      expect(auditCall.result).toBe('failed');
      expect(auditCall.lastError ?? auditCall.error).toBe('refund tx reverted');
    });
  });

  describe('POST /markets/pending/retry', () => {
    it('reports "error" with the message for failed markets and success for the rest', async () => {
      const retryPending = jest.fn().mockResolvedValue([
        { id: 'm-ok', outcome: 'ok', error: null },
        { id: 'm-fail', outcome: 'error', error: 'oracle timeout' },
        { id: 'm-cancel-fail', outcome: 'error', error: 'refund tx reverted' },
      ] satisfies RetryResult[]);
      const { controller, audit } = makeController({ retryPending });

      const res: any = await controller.retryPending(adminReq);

      expect(retryPending).toHaveBeenCalled();
      const results: RetryResult[] = res.results ?? res;
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'm-ok', outcome: 'ok' }),
          expect.objectContaining({ id: 'm-fail', outcome: 'error', error: 'oracle timeout' }),
          expect.objectContaining({ id: 'm-cancel-fail', outcome: 'error', error: 'refund tx reverted' }),
        ]),
      );

      // The audit row for the retry must not claim blanket success when any
      // market failed.
      const auditCall = audit.recordAdminAction.mock.calls[0]?.[0];
      if (auditCall) {
        expect(auditCall.result).not.toBe('ok');
      }
    });

    it('reports all-success retries as "ok"', async () => {
      const retryPending = jest.fn().mockResolvedValue([
        { id: 'm-ok', outcome: 'ok', error: null },
      ] satisfies RetryResult[]);
      const { controller, audit } = makeController({ retryPending });

      const res: any = await controller.retryPending(adminReq);

      const results: RetryResult[] = res.results ?? res;
      expect(results).toEqual([expect.objectContaining({ id: 'm-ok', outcome: 'ok' })]);

      const auditCall = audit.recordAdminAction.mock.calls[0]?.[0];
      if (auditCall) {
        expect(auditCall.result).toBe('ok');
      }
    });
  });
});