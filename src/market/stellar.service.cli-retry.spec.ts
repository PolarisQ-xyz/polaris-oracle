import { isTransientStellarCliError } from './stellar.service';
import { extractContractId, sanitizeCliError } from './stellar-cli-utils';

/**
 * Regression for: back-to-back `stellar` CLI calls sharing one source
 * account (deployMarket's `deploy` immediately followed by `initialize`)
 * failed live on testnet in more shapes than a fixed allowlist of error
 * strings could keep up with — "Contract not found", "HostError:
 * Error(Storage, MissingValue)" (the same RPC-hasn't-caught-up race, worded
 * differently), "TxBadSeq", "client error (SendRequest)", and a plain
 * submission timeout, all resolved by retrying. An early version of this
 * classifier allowlisted three exact strings and missed the other two the
 * very next time it ran against real testnet. `execStellarCli` now retries
 * everything except a confirmed contract-level rejection.
 */
describe('isTransientStellarCliError', () => {
  it('flags every RPC/network-level failure shape actually seen on testnet as retryable', () => {
    expect(isTransientStellarCliError('❌ error: Contract not found: CABC123')).toBe(true);
    expect(
      isTransientStellarCliError(
        '❌ error: transaction simulation failed: HostError: Error(Storage, MissingValue)\n\nEvent log (newest first):\n   0: [Diagnostic Event] topics:[error, Error(Storage, MissingValue)], data:"trying to get non-existing value for contract instance"',
      ),
    ).toBe(true);
    expect(isTransientStellarCliError('❌ error: transaction submission failed: TxBadSeq')).toBe(true);
    expect(isTransientStellarCliError('❌ error: client error (SendRequest)')).toBe(true);
    expect(isTransientStellarCliError('❌ error: transaction submission timeout')).toBe(true);
  });

  it('does not flag a genuine contract-level rejection as retryable', () => {
    // The contract's own Result::Err (bad strike price, insufficient
    // balance, an already-finalized market, ...) fails identically every
    // time — retrying it is pure wasted delay before the same failure.
    expect(
      isTransientStellarCliError(
        '❌ error: transaction simulation failed: HostError: Error(Contract, #3)\n\nEvent log (newest first):\n   0: [Diagnostic Event] topics:[error, Error(Contract, #3)], data:"escalating Ok(ScErrorType::Contract) frame-exit to Err"',
      ),
    ).toBe(false);
  });
});

describe('sanitizeCliError', () => {
  // Build the fake secret at runtime so no credential-shaped literal lives in the repo.
  const fakeSecret = ['S', 'A'.repeat(55)].join('');

  it('strips a fake S... secret from both message and stderr', () => {
    const raw = Object.assign(
      new Error(
        `Command failed: stellar contract invoke --source ${fakeSecret} --id CABC123\n❌ error: transaction simulation failed: HostError: Error(Contract, #2)\nstderr mentions ${fakeSecret}`,
      ),
      {
        stderr: `❌ error: transaction simulation failed: HostError: Error(Contract, #2)\nstderr mentions ${fakeSecret}`,
      },
    );

    const sanitized = sanitizeCliError(raw);

    expect(sanitized.message).not.toContain(fakeSecret);
    expect(sanitized.stderr ?? '').not.toContain(fakeSecret);
    // The contract error code must survive so deployAndInitialize can still
    // reconcile AlreadyInitialized.
    expect(sanitized.stderr ?? '').toContain('Error(Contract, #2)');
  });

  it('keeps the AlreadyInitialized reconciliation signal intact after sanitization', () => {
    const raw = Object.assign(
      new Error(
        `Command failed: stellar contract invoke --source ${fakeSecret} --id CABC123\n❌ error: transaction simulation failed: HostError: Error(Contract, #2)`,
      ),
      {
        stderr: `❌ error: transaction simulation failed: HostError: Error(Contract, #2)\nstderr mentions ${fakeSecret}`,
      },
    );

    const sanitized = sanitizeCliError(raw);

    expect(sanitized.stderr ?? '').toContain('Error(Contract, #2)');
    expect(sanitized.message).not.toContain(fakeSecret);
  });
});

describe('extractContractId', () => {
  const realId = 'C' + 'A'.repeat(55);

  it('picks the real contract id when stdout has a trailing non-id line', () => {
    const stdout = [
      '✅ Transaction confirmed',
      realId,
      'View on explorer: https://stellar.expert/explorer/testnet/contract/' + realId,
    ].join('\n');

    expect(extractContractId(stdout)).toBe(realId);
  });

  it('throws when stdout contains no valid contract id', () => {
    const stdout = ['✅ Transaction confirmed', 'View on explorer: https://stellar.expert/explorer/testnet'].join(
      '\n',
    );

    expect(() => extractContractId(stdout)).toThrow();
  });
});
