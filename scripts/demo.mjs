/**
 * The whole product on your own machine, against Stellar testnet: makes
 * throwaway keys, deploys its own vault and wallet factory, then starts the
 * server, which opens the first market by itself.
 *
 *   npm run demo                      15-minute rounds
 *   ROUND_MINUTES=60 npm run demo     longer ones
 *
 * Progress is kept in .demo/, so running it again continues where it stopped.
 * Delete that folder to start over. Nothing here is worth real money.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.demo');
const file = join(dir, 'stack.json');

const RPC = 'https://soroban-testnet.stellar.org';
const PASSPHRASE = 'Test SDF Network ; September 2015';
/** Shared testnet contracts: native XLM, the Reflector price feed, and a stand-in for the paid Pyth Lazer feed. */
const NATIVE_XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const REFLECTOR = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63';
const MOCK_LAZER = 'CB6BSWAUVLKDN7PM6USOBHOQI6M5YWQCOJFRVT6FQSXCAPQESLROPKQ2';
/** Passkeys are tied to one web address, and the wallet contracts check it. */
const WEB = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const PORT = process.env.PORT ?? '3001';
const VAULT_DEPOSIT = 10_000_000_000n; // 1,000 XLM: ten rounds before any winnings come back

const minutes = Number(process.env.ROUND_MINUTES ?? 15);
if (!Number.isFinite(minutes) || minutes < 5) fail('ROUND_MINUTES must be 5 or more.');
if (!existsSync(join(root, 'dist/main.js'))) fail('Build first: npm run build');
await run('stellar', ['--version']).catch(() =>
  fail('The Stellar CLI is needed to deploy contracts: https://developers.stellar.org/docs/tools/cli\nOr use Docker, which includes it: docker compose up --build'),
);

mkdirSync(join(dir, 'data'), { recursive: true, mode: 0o700 });
const stack = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
if (stack.web && stack.web !== WEB) fail(`.demo was set up for ${stack.web}. Delete it to use ${WEB}.`);
save({ web: WEB });

/** Runs a step once, ever. Testnet drops requests, so each gets a few tries. */
async function step(name, label, work) {
  if (stack[name] !== undefined) return stack[name];
  process.stdout.write(`${label}… `);
  for (let attempt = 1; ; attempt++) {
    try {
      const value = (await work()) ?? true;
      save({ [name]: value });
      console.log('done');
      return value;
    } catch (err) {
      const reason = String(err.stderr || err.message).trim().split('\n').slice(-4).join('\n');
      if (attempt === 5) fail(`failed.\n${reason}\n\nRun the same command again to continue from here.`);
      process.stdout.write('retrying… ');
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
}

const secret = await step('secret', 'Making a throwaway key', async () => Keypair.random().secret());
const address = Keypair.fromSecret(secret).publicKey();

async function stellar(...args) {
  // The key goes in the environment, not the arguments, where other users of the machine could read it.
  const { stdout } = await run('stellar', args, {
    cwd: root,
    timeout: 120_000,
    env: {
      ...process.env,
      STELLAR_ACCOUNT: secret,
      STELLAR_RPC_URL: RPC,
      STELLAR_NETWORK_PASSPHRASE: PASSPHRASE,
      STELLAR_CONFIG_HOME: join(dir, 'cli'),
    },
  });
  return stdout.trim().split('\n').at(-1).replaceAll('"', '');
}
const deploy = (wasm) => stellar('contract', 'deploy', '--wasm', `wasm/${wasm}.wasm`);
/** `done` recognises a call that went through although its answer was lost. */
const invoke = (id, done, ...args) =>
  stellar('contract', 'invoke', '--id', id, '--', ...args).catch((err) => {
    if (done.test(String(err.stderr))) return 'already done';
    throw err;
  });

await step('funded', 'Getting free test XLM', async () => {
  const res = await fetch(`https://friendbot.stellar.org?addr=${address}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok && !/already|exist/i.test(await res.text())) throw new Error(`Friendbot answered ${res.status}`);
});
/** "Already initialized" is error 2 in the vault and 1 in the factory. */
const ALREADY = (code) => new RegExp(`Error\\(Contract, #${code}\\)`);
const vault = await step('vault', 'Deploying the vault that funds each round', () => deploy('polaris_vault'));
await step('vaultReady', 'Setting it up', () => invoke(vault, ALREADY(2), 'initialize', '--admin', address, '--collateral', NATIVE_XLM));
await step('vaultFunded', 'Funding it with 1,000 test XLM', () =>
  invoke(vault, /(?!)/, 'deposit', '--from', address, '--amount', String(VAULT_DEPOSIT)),
);
const walletHash = await step('walletHash', 'Uploading the passkey wallet', () =>
  stellar('contract', 'upload', '--wasm', 'wasm/polaris_smart_wallet.wasm'),
);
const factory = await step('factory', 'Deploying the wallet factory', () => deploy('polaris_smart_wallet_factory'));
await step('factoryReady', 'Setting it up', () =>
  invoke(factory, ALREADY(1), 'initialize', '--admin', address, '--wasm_hash', walletHash, '--origin', Buffer.from(WEB).toString('hex')),
);
await step('keys', 'Making server keys', async () => ({
  admin: randomBytes(24).toString('hex'),
  wallets: randomBytes(32).toString('hex'),
  sessions: randomBytes(32).toString('hex'),
}));

console.log(`
Your contracts on testnet:
  vault           https://stellar.expert/explorer/testnet/contract/${vault}
  wallet factory  https://stellar.expert/explorer/testnet/contract/${factory}

Starting the server on http://localhost:${PORT}. The first round opens in about a minute.
Then open the web app at ${WEB}. Email login codes are printed below, not sent.
`);

const server = spawn(process.execPath, [join(root, 'dist/main.js')], {
  cwd: root,
  stdio: 'inherit',
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT,
    ORACLE_SECRET_KEY: secret,
    ADMIN_API_KEY: stack.keys.admin,
    EMAIL_WALLET_ENC_KEY: stack.keys.wallets,
    SESSION_JWT_SECRET: stack.keys.sessions,
    CORS_ORIGINS: WEB,
    EMAIL_WALLET_ORIGIN: WEB,
    EMAIL_WALLET_RP_ID: new URL(WEB).hostname,
    LAZER_CONTRACT: MOCK_LAZER,
    REFLECTOR_CONTRACT: REFLECTOR,
    NATIVE_XLM_SAC: NATIVE_XLM,
    VAULT_CONTRACT: vault,
    SMART_WALLET_FACTORY_CONTRACT: factory,
    SMART_WALLET_WASM_HASH: walletHash,
    MARKET_FACTORY_EXPIRY_SECS: String(Math.round(minutes * 60)),
    MARKET_FACTORY_GRACE_PERIOD_SECS: '600',
    MARKET_FACTORY_INTERVAL_SECS: '60',
    MARKETS_DB_FILE: join(dir, 'data', 'markets.db'),
  },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
server.on('exit', (code) => process.exit(code ?? 0));

function save(values) {
  Object.assign(stack, values);
  writeFileSync(file, JSON.stringify(stack, null, 2));
  chmodSync(file, 0o600);
}
function fail(message) {
  console.error(message);
  process.exit(1);
}
