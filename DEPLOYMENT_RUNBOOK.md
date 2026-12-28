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
| `EMAIL_WALLET_ENC_KEY` | 32‑byte hex AES‑256‑GCM key encrypting custodial email wallets. |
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
| `EMAIL_PROVIDER` | Unset: email login is off in production. Set `resend` to turn it on (also needs `RESEND_API_KEY`, `EMAIL_WALLET_ENC_KEY`, `SESSION_JWT_SECRET`, `EMAIL_WALLET_ORIGIN`, `SMART_WALLET_FACTORY_CONTRACT`). |
| `RESEND_API_KEY` | Required only if `EMAIL_PROVIDER=resend`. |
| `EMAIL_FROM` | `Polaris <login@polaris.app>` |
| `SETTLE_ORACLE_TOLERANCE_BPS` | `150` |
| `SETTLE_FRESHNESS_WINDOW_SECS` | `300` |
| `WALLET_DEPLOY_MAX_PER_HOUR` | `20`, per client IP |
| `WALLET_DEPLOY_GLOBAL_MAX_PER_HOUR` | `200`, across everyone |
| `RELAY_PREPARE_MAX_PER_MINUTE` | `60`, per client IP |
| `RELAY_SUBMIT_MAX_PER_MINUTE` | `30`, per client IP |
| `MAX_INCLUSION_FEE_STROOPS` | `1000000` (0.1 XLM). Most to bid per transaction; only the going rate is charged. If transactions time out while the network is busy, raise it. |
| `EMAIL_CODE_MAX_PER_HOUR_PER_ADDRESS` | `5` |
| `EMAIL_CODE_MAX_PER_HOUR_PER_CLIENT` | `10`, per client IP |
| `EMAIL_CODE_GLOBAL_MAX_PER_HOUR` | `100`, across everyone. Keep within the Resend quota. |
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

## Checking the vault after a deploy

Each automatic market takes its seed (100 XLM by default) from the vault, and
the backend redeems the vault's payout after every market is finalized. The
first boot after this was added works through the whole backlog.

1. **Is a market open?** `curl https://<app>/health` should show
   `"openMarkets": 1` or more within a few minutes of boot. If the vault was
   empty, the backend first redeems just enough finalized markets to fund the
   next one, then opens it.
2. **Is the backlog coming back?** The log prints one `vault redeemed 100.00 XLM
   from C...` line per market and a final `vault sweep recovered ... XLM`. The
   same numbers are in the admin API:
   ```bash
   curl -s -H "x-admin-key: $ADMIN_API_KEY" https://<app>/admin/treasury
   ```
   - `recovery.recoveredStroops` and `marketsRedeemed` go up as it works.
   - `recovery.retrying` lists markets whose redeem failed, with the reason and
     the next attempt. Delays grow from 5 minutes to 6 hours. A few entries that
     clear by themselves are normal on public testnet RPC.
   - `recovery.unusedWithdrawals` is money already withdrawn for a market that
     has not opened yet. It is reused by the next attempt. An entry that stays
     for more than about 15 minutes means deploys keep failing: look for
     `market factory failed` in the log.
3. **`/health` says `degraded`:** read `reasons`. It still answers 200, so Fly
   will not restart the machine over it. "Too low to open the next one" while a
   market is open usually clears when that market is redeemed. If it does not,
   deposit XLM into the vault with the Stellar CLI (`deposit --from --amount`).

To force a pass, call `POST /markets/factory/run` with the admin key.

## Upgrading an existing deployment

- New tables are created on boot (`vault_redemptions`, `vault_seeds`,
  `passkey_wallets`, `email_wallet_pending_keys`, `email_trade_requests`). No existing table changes, so
  rolling back to the previous version is safe for the database.
- If `WALLET_DEPLOY_MAX_PER_HOUR` was set as a secret to the old value of 5,
  remove it (`fly secrets unset`) to get the new default.
- Before turning email login on, confirm that `EMAIL_WALLET_ORIGIN` is the
  origin the wallet factory was initialized with.
- After a testnet reset every contract is gone. Redeploy them and start with a
  fresh database file.

Keep this runbook version‑controlled alongside the repository to ensure new contributors have a single source of truth for deployment configuration.
