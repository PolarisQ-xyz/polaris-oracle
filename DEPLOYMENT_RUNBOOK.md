# Fresh-Environment Deployment Runbook

This document enumerates **all Fly.io secrets and configuration** required to run a fresh Polaris Oracle deployment. Ensure each value is set before executing `flyctl deploy`.

## Required Secrets (7 total)

| Secret | Description |
|--------|-------------|
| `ORACLE_SECRET_KEY` | Stellar secret key; pays transaction fees. Required for all operations. |
| `DEPLOYER_SECRET_KEY` | Separate funded key for market deployment. Falls back to `ORACLE_SECRET_KEY` if unset. |
| `ADMIN_API_KEY` | Shared secret protecting admin endpoints. |
| `EMAIL_WALLET_ENC_KEY` | 32‑byte hex AES‑256‑GCM key encrypting custodial email wallets. |
| `SESSION_JWT_SECRET` | 32‑byte hex secret for signing JWT session tokens. |
| `PYTH_LAZER_TOKEN` | Token for accessing Pyth Lazer API (required for Lazer‑verified settles). |
| `RESEND_API_KEY` | Required when `EMAIL_PROVIDER=resend` for real email delivery. |

## Required Config (enforced by `assertProductionReady`)

These are plain configuration values (not secrets) that production boot validates. Missing or invalid values cause the app to refuse to start.

| Config | Description |
|--------|-------------|
| `CORS_ORIGINS` | Comma‑separated list of allowed origins. **Required in production** — `assertProductionReady` throws `CORS_ORIGINS is empty` if unset. |
| `EMAIL_WALLET_ORIGIN` | On‑chain origin for email wallets. Must match the smart wallet factory; production boot fails while it is the localhost default. |
| `EMAIL_WALLET_RP_ID` | Relying‑party ID for email wallets. Must match the factory origin. |
| `LAZER_CONTRACT` | Deployed `polaris-lazer-stellar` verifier contract ID. |
| `NATIVE_XLM_SAC` | Native XLM Stellar Asset Contract ID used as collateral. |
| `SMART_WALLET_FACTORY_CONTRACT` | Deployed & initialized `polaris-smart-wallet-factory` contract ID. |
| `VAULT_CONTRACT` | Deployed & initialized `polaris-vault` contract ID (capital‑efficiency vault). |
| `TREASURY_ADDRESS` | Protocol fee / AMM seed‑liquidity recipient address. |
| `FEED_CATALOG` | JSON array of `{feedId, hermesFeedId, symbol}` for market creation. Example: `[{"feedId":100,"hermesFeedId":"0xb7a8...","symbol":"XLM/USD"}]`. |
| `REFLECTOR_CONTRACT` | Deployed Reflector oracle contract ID (no safe default). |
| `REFLECTOR_ASSET` | Asset symbol used by the Reflector oracle, e.g., `XLM`. |
| `REFLECTOR_MAX_STALENESS_SECS` | Maximum staleness allowed for Reflector oracle data. |
| `REFLECTOR_TOLERANCE_BPS` | Tolerance (bps) for Reflector price deviation. |

## Optional Config (with defaults)

| Config | Default / Note |
|--------|----------------|
| `PORT` | `3000` (Fly.io sets this automatically; override only if needed). |
| `SMART_WALLET_WASM_HASH` | SHA‑256 hash of `polaris_smart_wallet.wasm` (used during factory initialization). |
| `MARKET_WASM_HASH` | SHA‑256 hash of `polaris_market.wasm`. |
| `PERPETUAL_WASM_HASH` | SHA‑256 hash of `polaris_perpetual.wasm`. |
| `MOCK_REDSTONE_CONTRACT` | Mock RedStone contract ID for perpetual markets. |
| `PYTH_LAZER_WS_URL` | `wss://pyth-lazer.dourolabs.app/v1/stream` |
| `PYTH_HERMES_URL` | `https://hermes.pyth.network` |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` |
| `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` |
| `STELLAR_NETWORK` | `testnet` |
| `EMAIL_PROVIDER` | `console` (use `resend` for real email delivery) |
| `EMAIL_FROM` | `Polaris <login@polaris.app>` |
| `SETTLE_ORACLE_TOLERANCE_BPS` | `150` |
| `WALLET_DEPLOY_MAX_PER_HOUR` | `5` |
| `FAUCET_MAX_PER_HOUR` | `3` |
| `FAUCET_AMOUNT_STROOPS` | `5000000000` (500 XLM) |

> **Note:** `PORT` is no longer a required secret. `fly.toml` sets `PORT = '3001'` in `[env]` to match `internal_port = 3001`, and the Dockerfile exposes the same port, so the image and Fly proxy stay in sync without an out-of-band secret.

## Deployment Steps
1. Populate a `.env` file (or Fly secrets) with **all required secrets and required config** above.
2. Verify secret presence with `fly secrets list`.
3. Deploy using:
   ```bash
   flyctl deploy
   ```
4. After deployment, confirm the app is healthy and that admin endpoints require the `ADMIN_API_KEY`.

## Fly Volume Ownership (`/app/data`)

The runtime stage runs as the non-root `node` user (uid 1000) and SQLite opens `./data/markets.db` in WAL mode, which requires write access to the directory for `markets.db-wal` and `markets.db-shm`. Fly volumes are typically root-owned when first mounted, and an existing volume keeps the ownership from when the image previously ran as root.

### Verify ownership

On a fresh or existing Fly machine, check the ownership of the mounted volume:

```bash
fly ssh console -C 'ls -ld /app/data'
```

Expected output shows `node` (uid 1000) as the owner, e.g.:

```
drwxr-xr-x 2 node node 4096 ... /app/data
```

If the directory is owned by `root`, the app will fail on boot with `SQLITE_CANTOPEN`/`EACCES` (or, for an existing volume, as soon as SQLite creates a new WAL or SHM file).

### Remediate a root-owned volume

If `/app/data` is root-owned, fix ownership once from a Fly machine shell:

```bash
fly ssh console -C 'chown -R node:node /app/data'
```

Then restart the machine so the app boots as `node` with a writable data directory:

```bash
fly machine restart <machine-id>
```

### Confirm the app can write WAL/SHM files

After remediation, verify the `node` user can create the database and its WAL/SHM sidecar files:

```bash
fly ssh console -C 'su node -c "touch /app/data/markets.db /app/data/markets.db-wal /app/data/markets.db-shm && ls -l /app/data"'
```

All three files should be created without permission errors and owned by `node`.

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
