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
- 1 to `MAX_CALLS_PER_BATCH` inner calls, every one with `allowFailure = false`
- every inner call targets a pool in that chain's `allowedPools`
- every inner call is `withdraw()` with withdrawn value (`pubSignals[2]`) zero

Then each batch is simulated with `eth_estimateGas`. A revert (stale proof,
already-spent note) is reported as failed and costs no gas.

## HTTP

| method | path | answer |
| --- | --- | --- |
| POST | `/migrate` | body `[{ txId, chainId, to, callData }]`, returns `{ success, failed, tracking: { [txId]: { supertxHash } }, errors }`. 502 if nothing was sent. |
| GET | `/migrate/status/:hash` | `{ status: PENDING \| MINING \| MINED_SUCCESS \| FAILED, error, txHash }` |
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
| `MAX_CALLS_PER_BATCH` | optional, default 20 |
| `MAX_BATCHES_PER_REQUEST` | optional, default 10 |

```json
{
  "1":  { "rpcUrl": "https://...", "allowedPools": ["0x..."], "maxFeePerGasGwei": 30, "minBalanceEth": 0.05 },
  "10": { "rpcUrl": "https://...", "allowedPools": ["0x..."], "minBalanceEth": 0.005 }
}
```

`multicallAddress` defaults to the canonical Multicall3. `maxFeePerGasGwei`
refuses to send during a gas spike. `minBalanceEth` logs a `LOW_BALANCE` line
after a send once the sender drops below it, which is the thing to alert on.

Run one instance at a time. The sender's nonces are managed in process, so two
concurrent instances can collide on a nonce (the second send fails, nothing is
lost, the user retries).

## Deploy

Build the self-contained bundles first (no `node_modules` needed at runtime):

```bash
yarn --cwd packages/migration-relayer bundle   # bundle/{lambda,node,web}.mjs
```

### AWS Lambda

`serverless.yml` deploys an HTTP API with reserved concurrency 1. The key is
read from Secrets Manager at deploy time.

```bash
aws secretsmanager create-secret --name pp-migration-relayer/private-key --secret-string 0x...
CHAIN_CONFIGS='{...}' npx serverless@3 deploy --stage prod
```

Handler: `bundle/lambda.handler` (also works behind a Lambda Function URL).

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
handler: `--entry-point=migrationRelayer --max-instances=1`, secrets via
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
