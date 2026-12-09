# migration-relayer

Relays v1 key migrations. The v1 site builds a Multicall3 `aggregate3` batch of
zero-amount `withdraw()` calls (each one moves a note to the new keys) and posts
it here. The relayer checks the batch, simulates it, and sends it from its own
funded EOA, so the user's wallet never appears on the migration transaction.

It replaces the Biconomy-based `0xbow-io/migration-relayer` lambda with the
same HTTP contract, so the v1 site only needs `MIGRATION_RELAYER_URL` pointed at
the new deployment.

## What it accepts

A batch is sent only if all of these hold, otherwise the whole request is
refused with 400 and nothing is broadcast:

- `to` is Multicall3 and the calldata is `aggregate3`
- 1 to `MAX_CALLS_PER_BATCH` inner calls (default 100: the site puts every
  note a user has on a chain in one batch), every one with `allowFailure = false`
- every inner call targets a pool in that chain's `allowedPools`
- every inner call is `withdraw()` with withdrawn value (`pubSignals[2]`) zero, its
  processooor is the multicall, its `data` is empty, and its bytes are the
  canonical encoding (no padding)

Then each batch is simulated with `eth_estimateGas` against the pending block.
A revert (stale proof, already-spent note) is reported as `simulation reverted`
and costs no gas. An RPC that does not answer is reported as `network
unavailable, try again` instead, so the site does not rebuild proofs for an
outage.

## Gas budget

A zero-value withdraw is valid on chain any number of times: each one spends a
nullifier and re-creates the note, so nothing in the calldata stops one note
holder from looping migrations on our gas. Two things bound it:

- `maxCallsPerHour` per chain (default 300). It counts withdraw() calls, not
  transactions, since a batch carries up to 100 and gas scales with them. Over
  it, batches are refused with
  `relayer is busy, try again later`.
- Keep only a small float on the sender. Top it up when `LOW_BALANCE` fires.

The budget is shared by everyone, so a looping caller can also use it up and
make real migrations wait for the hour. The relayer cannot tell callers apart:
the v1 site calls it server side, so every request comes from the site. A
per-user limit would have to live in the site's `/api/migrate` route.

The budget is counted per instance, which is another reason to run one.

A batch that was already sent in the last 30 minutes returns the earlier hash
instead of being sent again, so a client that timed out and retries does not
pay twice.

## HTTP

| method | path | answer |
| --- | --- | --- |
| POST | `/migrate` | body `[{ txId, chainId, to, callData }]`, returns `{ success, failed, tracking: { [txId]: { supertxHash } }, errors }`. 502 if nothing was sent. |
| GET | `/migrate/status/:hash` | `{ status: PENDING \| MINING \| MINED_SUCCESS \| FAILED, error, txHash }` |
| POST | `/migrate/status` | body `{ hash }`, same answer. Keeps the hash out of URLs and request logs. |
| GET | `/health` | `{ ok, address }`, the sender address to fund |

`supertxHash` keeps the old field name so the site needs no change. It is the
plain transaction hash.

## Configuration

Two required environment variables. Every platform below injects them from its
own secret store, so the key is never in the repo or the image.

| variable | value |
| --- | --- |
| `RELAYER_PRIVATE_KEY` | sender EOA key. Fund it with native gas on every configured chain. |
| `CHAIN_CONFIGS` | JSON, see below |
| `MAX_CALLS_PER_BATCH` | optional, default 100 |
| `MAX_BATCHES_PER_REQUEST` | optional, default 10 |

```json
{
  "1":  { "rpcUrl": "https://...", "allowedPools": ["0x..."], "maxFeePerGasGwei": 30, "minBalanceEth": 0.05 },
  "10": { "rpcUrl": "https://...", "allowedPools": ["0x..."], "minBalanceEth": 0.005 }
}
```

`multicallAddress` defaults to the Multicall3 copy the v1 site sends to
(`0x35C06897600d29587515C526e523984e176Bf747`, payable fallback, same address
on Ethereum, OP, Arbitrum and BSC). Each tx offers up to 2x
the base fee (only what is used is paid) so a short spike does not strand it.
`maxFeePerGasGwei` caps that offer and refuses to send when even the plain
estimate is above it. `minPriorityFeeGwei` sets a floor for the tip, for RPCs
that suggest one far below what blocks pay (Alchemy on Ethereum suggests ~180
wei; blocks pay ~0.025 gwei, so 0.03 is a sane floor there). `maxCallsPerHour` is the gas budget above.
`minBalanceEth` logs `LOW_BALANCE` after a send once the sender drops below it,
an empty sender logs `OUT_OF_FUNDS`, and 3 or more unmined sends on a chain
log `STUCK_TXS` and pause new sends (`relayer is busy`) until they clear. Alert
on all three.

### Instances

Sends on a chain are serialized inside an instance, and the nonce is read from
the node for each send, so a failed send leaves no gap. Each tx is signed
locally and its hash checked on chain before anything is called a failure, so
an "already known" or a lost answer is never sent twice. A nonce collision with
another instance is re-simulated and retried once.

The gas budget is counted in memory, so it is only a real total on a single
instance. Every deploy here is pinned to one:

- Cloud Run: `--max-instances 1` (one instance still takes up to 80 requests
  at once).
- Cloud Functions gen 2: `--max-instances 1 --concurrency 80 --cpu 1`.
- Lambda: `reservedConcurrency: 1`. Lambda serves one request per copy, so a
  request arriving mid-migration gets a 429. The v1 site retries status polls
  on error, and a refused migration is retried by the user.
- Vercel cannot cap instances, so each new instance starts with a fresh
  budget. Use it only with a Vercel Firewall rate limit on `/migrate`, or pick
  one of the others.

## Deploy

Build the self-contained bundles first (no `node_modules` needed at runtime):

```bash
yarn --cwd packages/migration-relayer bundle   # bundle/{lambda,node,web}.mjs
```

### AWS Lambda

`serverless.yml` deploys a Lambda Function URL (an HTTP API caps requests at
30 s, too short for several batches) with a 120 s timeout and reserved
concurrency 1 (see Instances above). The key is read from Secrets Manager at deploy time.

```bash
aws secretsmanager create-secret --name pp-migration-relayer/private-key --secret-string 0x...
CHAIN_CONFIGS='{...}' npx serverless@3 deploy --stage prod
```

Handler: `bundle/lambda.handler`. It also works behind an HTTP API (payload v2) for small requests.

### Google Cloud Run

```bash
docker build -f packages/migration-relayer/Dockerfile -t REGION-docker.pkg.dev/PROJECT/relayers/migration-relayer .
docker push REGION-docker.pkg.dev/PROJECT/relayers/migration-relayer
gcloud run deploy migration-relayer \
  --image REGION-docker.pkg.dev/PROJECT/relayers/migration-relayer \
  --max-instances 1 --allow-unauthenticated \
  --set-secrets RELAYER_PRIVATE_KEY=migration-relayer-key:latest,CHAIN_CONFIGS=migration-relayer-chains:latest
```

### Google Cloud Functions (gen 2)

The `migrationRelayer` export of `bundle/node.mjs` is a standard `(req, res)`
handler: `--entry-point=migrationRelayer --max-instances=1 --concurrency=80 --cpu=1`, secrets via
`--set-secrets` as above.

### Vercel

Create a Vercel project with root directory `packages/migration-relayer`.
`vercel.json` builds the bundle and routes `/migrate`, `/migrate/status/:hash`
and `/health` to the functions in `api/`. Add `RELAYER_PRIVATE_KEY` as a
Sensitive environment variable and `CHAIN_CONFIGS` as a normal one.

### Anywhere else

`PORT=8080 node bundle/node.mjs`

## Privacy

The relayer logs only the chain and the outcome of each send. It does not log
the txId, the transaction hash or any calldata, because the platform's request
log already holds the caller's IP and time and a hash next to it would tie that
IP to the migrated notes. RPC errors are logged with URLs stripped, since RPC
URLs usually carry an API key.

## Develop

```bash
yarn --cwd packages/migration-relayer test
yarn --cwd packages/migration-relayer check-types
yarn --cwd packages/migration-relayer lint
```
