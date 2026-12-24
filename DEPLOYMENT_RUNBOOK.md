# Fresh-Environment Deployment Runbook

This document enumerates **all Fly.io secrets** required to run a fresh Polaris Oracle deployment. Ensure each secret is set before executing `flyctl deploy`.

## Required Secrets (19 total)

| Secret | Description |
|--------|-------------|
| `ORACLE_SECRET_KEY` | Stellar secret key; pays transaction fees. Required for all operations. |
| `ADMIN_API_KEY` | Shared secret protecting admin endpoints. |
| `DEPLOYER_SECRET_KEY` | (Optional) Separate funded key for market deployment. Falls back to `ORACLE_SECRET_KEY` if unset. |
| `LAZER_CONTRACT` | Deployed `polaris-lazer-stellar` verifier contract ID. |
| `NATIVE_XLM_SAC` | Native XLM Stellar Asset Contract ID used as collateral. |
| `SMART_WALLET_FACTORY_CONTRACT` | Deployed & initialized `polaris-smart-wallet-factory` contract ID. |
| `SMART_WALLET_WASM_HASH` | SHA‑256 hash of `polaris_smart_wallet.wasm` (used during factory initialization). |
| `VAULT_CONTRACT` | Deployed & initialized `polaris-vault` contract ID (capital‑efficiency vault). |
| `TREASURY_ADDRESS` | Protocol fee / AMM seed‑liquidity recipient address. |
| `FEED_CATALOG` | JSON array of `{feedId, hermesFeedId, symbol}` for market creation. Example: `[{"feedId":100,"hermesFeedId":"0xb7a8...","symbol":"XLM/USD"}]`. |
| `MARKET_WASM_HASH` | SHA‑256 hash of `polaris_market.wasm`. |
| `PERPETUAL_WASM_HASH` | SHA‑256 hash of `polaris_perpetual.wasm`. |
| `MOCK_REDSTONE_CONTRACT` | (Optional) Mock RedStone contract ID for perpetual markets. |
| `REFLECTOR_CONTRACT` | Deployed Reflector oracle contract ID (no safe default). |
| `REFLECTOR_ASSET` | Asset symbol used by the Reflector oracle, e.g., `XLM`. |
| `REFLECTOR_MAX_STALENESS_SECS` | Maximum staleness allowed for Reflector oracle data. |
| `REFLECTOR_TOLERANCE_BPS` | Tolerance (bps) for Reflector price deviation. |
| `PYTH_LAZER_TOKEN` | Token for accessing Pyth Lazer API (required for Lazer‑verified settles). |
| `EMAIL_WALLET_ENC_KEY` | 32‑byte hex AES‑256‑GCM key encrypting custodial email wallets (legacy single-key form; still accepted for unprefixed blobs). |
| `EMAIL_WALLET_ENC_KEYS` | (Optional) Key ring of `kid=hex` pairs, comma‑separated, used to decrypt `v1:<kid>:<base64>` blobs. Required once rotation has started. |
| `EMAIL_WALLET_ENC_KEY_ACTIVE` | (Optional) `kid` from `EMAIL_WALLET_ENC_KEYS` used to encrypt new blobs. Defaults to the legacy `EMAIL_WALLET_ENC_KEY` when unset. |
| `SESSION_JWT_SECRET` | 32‑byte hex secret for signing JWT session tokens. |

## Optional Secrets (with defaults)

| Secret | Default / Note |
|--------|----------------|
| `PYTH_LAZER_WS_URL` | `wss://pyth-lazer.dourolabs.app/v1/stream` |
| `PYTH_HERMES_URL` | `https://hermes.pyth.network` |
| `CORS_ORIGINS` | Comma‑separated list; defaults to empty (no CORS). |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` |
| `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` |
| `STELLAR_NETWORK` | `testnet` |
| `EMAIL_PROVIDER` | `console` (use `resend` for real email delivery) |
| `RESEND_API_KEY` | Required only if `EMAIL_PROVIDER=resend`. |
| `EMAIL_FROM` | `Polaris <login@polaris.app>` |
| `SETTLE_ORACLE_TOLERANCE_BPS` | `150` |
| `WALLET_DEPLOY_MAX_PER_HOUR` | `5` |
| `FAUCET_MAX_PER_HOUR` | `3` |
| `FAUCET_AMOUNT_STROOPS` | `5000000000` (500 XLM) |

## Deployment Steps
1. Populate a `.env` file (or Fly secrets) with **all required secrets** above.
2. Verify secret presence with `fly secrets list`.
3. Deploy using:
   ```bash
   flyctl deploy
   ```
4. After deployment, confirm the app is healthy and that admin endpoints require the `ADMIN_API_KEY`.

## Rotating `EMAIL_WALLET_ENC_KEY`

Custodial email wallet private keys are stored in `email_wallets.encrypted_private_key`. New blobs are written as `v1:<kid>:<base64>` (version byte + key id + AES‑256‑GCM `iv ‖ authTag ‖ ciphertext`), so the encryption key can be rotated without downtime. Legacy unprefixed blobs are still decrypted with `EMAIL_WALLET_ENC_KEY`.

Rotation is a three‑phase procedure:

1. **Introduce the new key alongside the old one.** Generate a fresh 32‑byte hex key and a short key id (e.g. `k2`), then set:
   ```bash
   fly secrets set \
     EMAIL_WALLET_ENC_KEYS="k1=<old-hex>,k2=<new-hex>" \
     EMAIL_WALLET_ENC_KEY_ACTIVE="k2"
   ```
   Keep `EMAIL_WALLET_ENC_KEY=<old-hex>` set as well until every row has been re‑encrypted — it is what decrypts legacy unprefixed blobs. New writes immediately use `k2`; existing rows still decrypt via `k1`/legacy.

2. **Re‑encrypt existing rows.** Run the rotation script against the production database, first as a dry run and then for real:
   ```bash
   npx tsx scripts/rotate-email-wallet-key.ts --dry-run
   npx tsx scripts/rotate-email-wallet-key.ts
   ```
   The script runs inside a single SQLite transaction: it decrypts each row with the key identified by its blob (or the legacy key), re‑encrypts it under `EMAIL_WALLET_ENC_KEY_ACTIVE`, decrypts the result again to verify, and only then commits. `--dry-run` performs the same decrypt/encrypt/verify pass and reports the rows that would change without writing anything. If any row fails to decrypt or verify, the transaction is rolled back and no rows are modified.

3. **Retire the old key.** Once the script reports zero remaining rows under the old key id (and no legacy unprefixed blobs), remove the old key from the key ring and drop the legacy variable:
   ```bash
   fly secrets set \
     EMAIL_WALLET_ENC_KEYS="k2=<new-hex>" \
     EMAIL_WALLET_ENC_KEY_ACTIVE="k2"
   fly secrets unset EMAIL_WALLET_ENC_KEY
   ```
   Verify the app still starts and that a custodial wallet login succeeds before considering the rotation complete.

Keep this runbook version‑controlled alongside the repository to ensure new contributors have a single source of truth for deployment configuration.

---

# Horizontal-Scaling Design Doc: Moving Off SQLite-on-One-Fly-Volume

> Status: design / "what would it take" — **not** a migration plan. No repository or schema changes are made by this document.

## Motivation

All five `*.repository.ts` files call `better-sqlite3` synchronously against a single SQLite file on one attached Fly volume. That is a hard ceiling on running more than one backend instance:

- **Single writer, single host.** `better-sqlite3` is an in-process, synchronous driver. Only the machine that has the volume mounted can open the DB, so a second Fly machine cannot serve writes (or reads, without a shared volume).
- **No shared volume across machines.** A Fly volume is pinned to one machine/region. Scaling out means either replicating the file (unsafe for concurrent writers) or moving state to a networked DB.
- **Synchronous calls block the event loop.** Every query is a blocking call on the Node event loop; under load this caps throughput per instance regardless of instance count.
- **No multi-writer concurrency.** SQLite serializes writes via file locks; two processes writing the same file on a shared mount corrupt or block each other.

## What actually breaks when scaling past one instance

| Concern | Current behavior | Breaks when |
| --- | --- | --- |
| Writes from >1 instance | Single file, single writer | Any second instance tries to write |
| Read-after-write consistency | Same process/file | Instances on different volumes diverge |
| `MarketFactoryService` races | Relies on in-process serialization | Two instances race to create/update the same market/perpetual |
| Event-loop throughput | Sync `better-sqlite3` calls | Concurrency grows; one slow query stalls all requests |
| Backups / failover | Volume-bound | Machine loss takes the DB with it |

## Tables that must move to a real multi-writer DB (Postgres) first

These are the tables that require cross-instance coordination and are the ones `MarketFactoryService` races against. They need transactional guarantees, unique constraints, and row-level locking that SQLite-on-one-volume cannot provide across instances:

1. **`markets`** — created/updated by `MarketFactoryService`; concurrent instances must not create duplicate or conflicting market rows. Needs unique constraints + `INSERT ... ON CONFLICT` / transactions.
2. **`perpetuals`** — same race surface as `markets`; lifecycle state transitions must be atomic across instances.

These two are the **first** to migrate because they are the write-contended, correctness-critical tables where a race produces duplicate or inconsistent state.

## Tables that can stay file-local longer

These are append-only or low-contention and tolerate being per-instance or replicated lazily:

- **`odds_snapshots`** — append-only time-series data. No cross-instance coordination required; can remain file-local (or move to object storage / a time-series store) well after `markets`/`perpetuals` migrate.
- Other append-only / read-mostly tables can follow the same pattern: keep on the local volume until a concrete need (shared reads, retention, analytics) forces a move.

## Suggested migration shape (for a future issue)

1. Introduce a Postgres connection + migration for `markets` and `perpetuals` only.
2. Route `MarketFactoryService` (and the repositories backing those two tables) to Postgres; keep the remaining repositories on SQLite.
3. Run a one-time backfill from the SQLite file into Postgres for those tables.
4. Only after that, evaluate moving `odds_snapshots` and other append-only tables.

## Explicitly out of scope

- Actually migrating any repository or the database.
- Changing the schema, drivers, or deployment topology.
- This document is the "what would it take" reference for a later, dedicated migration issue.
