import { BadRequestException } from '@nestjs/common';
import { Keypair, scValToNative } from '@stellar/stellar-sdk';
import { marketSpec } from './contracts';
import { buildSponsoredCallArgs, coerceWireArgs, feeBearingAmount, AUTH_ADDRESS_PARAM, SPONSORABLE_FUNCTIONS } from './wire-args';

/**
 * Regression coverage for a real bug: `AuthRelayService` originally built
 * sponsored calls straight from client-supplied `wireArgs`, which never
 * included the wallet's own address at all (the frontend only ever sent
 * things like `prediction`/`collateral_amount`). `coerceWireArgs` silently
 * *skips* any parameter missing from its input rather than erroring, so
 * this didn't fail loudly — every trade would have broken downstream
 * instead, either at simulation (no valid Address where the contract
 * expects one) or at the "no authorization entry recorded" check in
 * `AuthRelayService.prepare`. Exercising the real market spec here (not a
 * hand-rolled fake) so this stays honest about what `contract.Spec` would
 * actually accept.
 */
describe('buildSponsoredCallArgs', () => {
  const wallet = Keypair.random().publicKey();
  const other = Keypair.random().publicKey();

  it('every sponsorable function has a known auth-address parameter', () => {
    for (const fn of SPONSORABLE_FUNCTIONS) {
      expect(marketSpec.getFunc(fn).inputs().some((i) => i.name().toString() === AUTH_ADDRESS_PARAM[fn])).toBe(
        true,
      );
    }
  });

  it('injects the wallet address into "user" for buy, even though the caller never supplied it', () => {
    const scArgs = buildSponsoredCallArgs(marketSpec, 'buy', wallet, {
      prediction: 'Yes',
      collateral_amount: '1000',
      min_shares_out: '0',
    });
    expect(scValToNative(scArgs[0])).toBe(wallet);
  });

  it('injects the wallet address into "user" for split/merge/sell/redeem', () => {
    for (const fn of ['split', 'merge', 'redeem'] as const) {
      const wireArgs: Record<string, string> = fn === 'redeem' ? {} : { amount: '500' };
      const scArgs = buildSponsoredCallArgs(marketSpec, fn, wallet, wireArgs);
      expect(scValToNative(scArgs[0])).toBe(wallet);
    }

    const sellArgs = buildSponsoredCallArgs(marketSpec, 'sell', wallet, {
      prediction: 'No',
      shares_in: '100',
      min_collateral_out: '0',
    });
    expect(scValToNative(sellArgs[0])).toBe(wallet);
  });

  it('injects the wallet address into "from" for transfer, leaving the caller-supplied "to" untouched', () => {
    const scArgs = buildSponsoredCallArgs(marketSpec, 'transfer', wallet, {
      to: other,
      prediction: 'Yes',
      amount: '250',
    });
    // transfer(from, to, prediction, amount) — from is injected, to is caller-supplied.
    expect(scValToNative(scArgs[0])).toBe(wallet);
    expect(scValToNative(scArgs[1])).toBe(other);
  });

  it('a caller-supplied address is overridden by the wallet address, not merged/ignored', () => {
    // If a caller tried to pass a spoofed 'user' in wireArgs, the injected
    // wallet address (derived server-side from the signed entry) must win —
    // otherwise the auth-address binding this whole fix exists for is moot.
    const scArgs = buildSponsoredCallArgs(marketSpec, 'redeem', wallet, {
      user: other,
    } as unknown as Record<string, string>);
    expect(scValToNative(scArgs[0])).toBe(wallet);
  });

  it('throws for a function with no known auth-address parameter', () => {
    expect(() => buildSponsoredCallArgs(marketSpec, 'get_market', wallet, {})).toThrow(
      /not a sponsorable function/,
    );
  });
});

describe('coerceWireArgs', () => {
  it('silently omits parameters absent from wireArgs rather than throwing — the exact behavior that made the address bug quiet', () => {
    const args = coerceWireArgs(marketSpec, 'buy', { prediction: 'Yes' });
    expect(args).not.toHaveProperty('user');
    expect(args).not.toHaveProperty('collateral_amount');
    expect(args).toHaveProperty('prediction');
  });

  it('rejects a non-string Prediction tag with a 400 listing the allowed values', () => {
    let caught: unknown;
    try {
      coerceWireArgs(marketSpec, 'buy', { prediction: 1 } as unknown as Record<string, string>);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).message).toMatch(/prediction must be one of Yes, No/);
  });

  it('rejects an unknown Prediction tag with a 400 listing the allowed values', () => {
    let caught: unknown;
    try {
      coerceWireArgs(marketSpec, 'buy', { prediction: 'Maybe' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).message).toMatch(/prediction must be one of Yes, No/);
  });

  it('still encodes valid Prediction tags exactly as before', () => {
    for (const tag of ['Yes', 'No'] as const) {
      const args = coerceWireArgs(marketSpec, 'buy', { prediction: tag });
      expect(args.prediction).toEqual({ tag, values: undefined });
    }
  });

  it('rejects an invalid address argument with a 400 naming the argument', () => {
    const wallet = Keypair.random().publicKey();
    let caught: unknown;
    try {
      coerceWireArgs(marketSpec, 'transfer', {
        from: wallet,
        to: 'not-a-stellar-address',
        prediction: 'Yes',
        amount: '250',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
    expect((caught as BadRequestException).message).toContain('to');
  });

  it('rejects a missing required argument with a 400 naming the argument', () => {
    const wallet = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    let caught: unknown;
    try {
      coerceWireArgs(marketSpec, 'transfer', {
        from: wallet,
        to: other,
        prediction: 'Yes',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
    expect((caught as BadRequestException).message).toContain('amount');
  });

  it('rejects an object-valued argument with a 400 naming the argument', () => {
    const wallet = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    let caught: unknown;
    try {
      coerceWireArgs(marketSpec, 'transfer', {
        from: wallet,
        to: other,
        prediction: 'Yes',
        amount: { nested: 'value' } as unknown as string,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
    expect((caught as BadRequestException).message).toContain('amount');
  });

  it('produces the same ScVals as before for valid calls', () => {
    const wallet = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    const args = coerceWireArgs(marketSpec, 'transfer', {
      from: wallet,
      to: other,
      prediction: 'Yes',
      amount: '250',
    });
    const scVals = marketSpec.funcArgsToScVals('transfer', args);
    expect(scValToNative(scVals[0])).toBe(wallet);
    expect(scValToNative(scVals[1])).toBe(other);
    expect(scValToNative(scVals[2])).toBe('Yes');
    expect(scValToNative(scVals[3])).toBe(250n);
  });
});

/**
 * Regression for another real bug, found live: `wallet.controller.ts`/
 * `email-auth.controller.ts` only ever read `args.collateral_amount` when
 * recording a trade's fee-revenue row, which is `buy`'s wire-arg name —
 * `sell`'s is `shares_in`. Every `sell` therefore got its
 * `collateral_amount` recorded as `undefined`, which
 * `AdminController.feeRevenue()` treats as "skip this row," so no `sell`
 * ever contributed to fee-revenue totals for any market or perpetual,
 * silently, since this dashboard shipped. Confirmed live against a real
 * perpetual market: buy contributed a nonzero fee-revenue row, sell did
 * not, until this fix.
 */
describe('feeBearingAmount', () => {
  it("reads buy's fee-bearing amount from collateral_amount", () => {
    expect(feeBearingAmount('buy', { collateral_amount: '1000000', prediction: 'Yes' })).toBe('1000000');
  });

  it("reads sell's fee-bearing amount from shares_in, not collateral_amount", () => {
    expect(feeBearingAmount('sell', { shares_in: '500000', prediction: 'Yes' })).toBe('500000');
    expect(feeBearingAmount('sell', { collateral_amount: '999', shares_in: '500000' })).toBe('500000');
  });

  it('returns undefined for functions that never charge a fee', () => {
    expect(feeBearingAmount('split', { amount: '1000' })).toBeUndefined();
    expect(feeBearingAmount('merge', { amount: '1000' })).toBeUndefined();
    expect(feeBearingAmount('redeem', {})).toBeUndefined();
    expect(feeBearingAmount('transfer', { amount: '1000' })).toBeUndefined();
  });

  it('returns undefined when the expected key is absent, rather than throwing', () => {
    expect(feeBearingAmount('sell', { prediction: 'Yes' })).toBeUndefined();
  });
});
