# AGENTS.md — LeaseChain (INE5458 PD3)

Guide for AI coding agents (and humans) working in this repository. Read it before changing anything.

LeaseChain is a test-only prototype for a university course: a permissioned Hyperledger Besu network where
fictitious organizations sign B2B vehicle-subscription contracts, report vehicle events, get paid in a BRS
stablecoin and reconcile everything. **Nothing here has real value. Never use production credentials, real
money or real personal data.** The professor's rule: test environments only.

## 1. Get it running (fresh clone)

```bash
git clone --recurse-submodules https://github.com/car2100/leasechain.git && cd leasechain
make setup        # doctor → submodules + npm ci → generate keys/genesis → start Besu → wait for blocks → deploy
make dashboard    # http://127.0.0.1:4100 (step-by-step demo console)
make demo         # or: run the whole story in the terminal
```

- Prerequisites (checked by `make doctor`): Docker with Compose v2, Node ≥ 22.18, Foundry (`foundryup`),
  Python 3, git, curl. Windows: use WSL2 (Ubuntu) with Docker Desktop's WSL integration and run everything
  inside WSL.
- No `.env` is needed for the default mode. The first command creates `.env` with a generated lab mnemonic.
- To record or rerun the story from step 1: `make redeploy` (fresh contract suite on the same chain).
- To wipe the chain completely: `make clean-chain && make up && make deploy`.
- No Docker: `make anvil` in one terminal, `make anvil-demo` in another (single-node dev chain).

## 2. The two issuer modes

| `NORA_MODE` | What it does | Accounts needed |
|---|---|---|
| `mock` (default) | Local Nora issuer: Pix is simulated, BRS is minted only on the local Besu network | none |
| `sandbox` | Each payment is a real onramp intent on Nora's sandbox API; Nora mints test BRS on Base Sepolia to the group wallet; the gateway relays the same amount into the vault on Besu | a Nora sandbox API key (see §6) |

Everything else (contracts, failure paths, reconciliation, dashboard) is identical in both modes. Use `mock`
unless the task is specifically about the Nora integration.

## 3. Repository map

```
contracts/src/            Solidity 0.8.25 (Foundry, via_ir, OpenZeppelin 5.1 as submodule)
  RoleRegistry.sol          organizations, members, roles (OPERATOR, INSPECTOR, TOKEN_ISSUER, FINANCIER…)
  PlanRegistry.sol          subscription plans published by operators
  SubscriptionManager.sol   offer → EIP-712 customer acceptance → activation; versioned amendments
  AttestationRegistry.sol   signed vehicle events (odometer, delivery, maintenance) with issuer-kind checks, supersede
  BillingEngine.sol         period close, charge = base + excess km, legal-invoice hash anchoring, revisions
  ReceivablesRegistry.sol   assignment of future rents to a FIDC (customer ack + fund accept), no double assignment
  SettlementVault.sol       receives BRS per Pix, releases rent → receivable owner and fee → platform, holds disputes
  DisputeManager.sol        dispute window, partial hold, resolution (Corrected/Rejected), refunds
  TestBRS.sol               BRS stand-in: mint only by TOKEN_ISSUER, one mint per Pix id (DuplicatePix), holders restricted
  SignedActions.sol, Types.sol  EIP-712 helpers and shared structs
contracts/test/           PD3Scenarios.t.sol (story + failure paths), SettlementConservation.t.sol (fuzz/invariant)
network/                  setup.sh (keys + QBFT genesis, 4 validators + 1 RPC node), docker-compose.yml
services/src/             Node 22 TypeScript, run directly (no build), viem 2
  config.ts                 env loading (.env + process env), actors (mnemonic index per org), Nora chain table
  chain.ts                  clients, send/read helpers, EIP-712 signing, artifacts from contracts/out
  deploy.ts                 deploys the 9 contracts, registers the fictitious organizations → deployments/<network>.json
  scenario.ts               STEPS: the demo story, one object per step (see §4)
  offchain.ts               off-chain world: Nora issuer (MockNora / NoraSandbox), legal invoices, Pix ledger
  reconcile.ts              issuer ledger × invoices × chain (× Base Sepolia balance in sandbox)
  state.ts                  dashboard state: timeline from events, balances, validators
  server.ts                 HTTP API + static dashboard on 127.0.0.1:4100
  cli.ts                    deploy | demo [step…] | steps | reconcile [--fix] | reset | nora [register-wallet|grant]
web/                      dashboard (index.html, app.js, style.css), static, no build step
scenarios/unit_economics.py  white paper §15 funding-savings scenarios
docs/                     TRACEABILITY.md (white paper → code, failure paths), NORA.md (Nora integration, PT-BR)
scripts/doctor.sh         prerequisite check
deployments/, services/data/  runtime output (gitignored)
```

Runtime data lives in `services/data/<network>-<first 8 hex of RoleRegistry>/` (scenario context, Nora ledger,
legal invoices). Each deployment gets its own folder, so `make redeploy` starts clean.

## 4. How the demo story works

`services/src/scenario.ts` exports `STEPS`. Each step is:

```ts
{ id, act, title, who, expect: "success" | "reject", explain, async run(c, log, txs) { … } }
```

`c` is the persisted scenario context (ids created by earlier steps), `log` prints a line (terminal and
dashboard), `txs` collects transactions shown in the timeline. `must(...)` asserts success; the attack steps
expect the contract to revert and print the custom error. Order of the main story:

`plan offer accept delivery activate assign acknowledge fundAccept` (act 1–2) →
`attackWorkshop attackForgery attackDoubleAssign conflictAmend attackOutsider` (act 3, all rejected) →
`odometer1 close1 pay1 reconcileMint dispute1 release1 correct1 resolve1 reinvoice1` (act 4) →
`redeem reconcile` (act 5). Extras: `doublePay tamper untamper validatorDown validatorUp`.

Run one step: `cd services && node src/cli.ts demo <id>`. List: `node src/cli.ts steps`.

Reconciliation codes (`reconcile.ts`): invoices `INVOICE_OK/STALE/TAMPERED/MISSING/NOT_ANCHORED/AMOUNT_MISMATCH`;
payments `UNPAID`, `PAID`, `UNDERPAID`, `OVERPAID`, `PIX_NOT_MINTED`, `ORPHAN_CREDIT`, `CREDIT_AMOUNT_MISMATCH`;
settlement `DISPUTE_WINDOW`, `READY_TO_RELEASE`, `HELD`, `SETTLED`, `SPLIT_MISMATCH`, `CREDIT_DUE`;
totals `RESERVE_OK/MISMATCH`, `VAULT_OK/MISMATCH`, `VAULT_PAID_MISMATCH`, `PAYOUT_PENDING`, and in sandbox
mode `BACKING_OK/SHORT/UNKNOWN`. `reconcile --fix` retries failed mints (safe: `DuplicatePix`).

## 5. Common tasks

- **Change a contract**: edit `contracts/src`, run `make test`, then `make redeploy` (services read ABIs and
  bytecode from `contracts/out`, which `make build` regenerates; `deploy`/`redeploy` build first).
- **Add a demo step**: add an object to `STEPS` in the right position; keep `id` unique; it appears in the
  dashboard automatically. Reset local progress with `node src/cli.ts reset` or redeploy.
- **Add a reconciliation check**: push a finding `{ level, code, message, action? }` in `reconcile.ts`; the
  dashboard and CLI render it.
- **Dashboard**: edit `web/`, reload the page (the server serves files as they are).
- **Verify before finishing**: `make test`, `cd services && npm run typecheck`, `make redeploy && make demo`
  (ends with `status: OK`).

## 6. Nora sandbox (only for `NORA_MODE=sandbox`)

What is already provisioned for the group (organization **INE5458** on app.nora.finance, sandbox):

- Whitelister on Base Sepolia `0xf8bd626b13aa5d9b05d2127c1fc179a216b9aff2`, owned by the group wallet.
- Destination wallet `0xE56A12dd637b29D93136e2b376aC9B94543c570d`: registered, `active`, limit R$ 50,000/day.
- Test BRS on Base Sepolia: `0x0000884179F857221EFC49C21BCb94af93CEB125` (6 decimals).

To use it from another machine you only need, in `.env` (copy from `.env.example`):

```
NORA_MODE=sandbox
NORA_BASE_URL=https://sandbox.api.nora.finance
NORA_API_KEY=sk_test_...        # your own key: ask Carlos to invite you to the INE5458 org, then API Keys → Create
NORA_WALLET=0xE56A12dd637b29D93136e2b376aC9B94543c570d
```

`NORA_WALLET` makes the adapter use the authorized group wallet without its private key, so nobody needs to
share the mnemonic. Keys expire after 7 days and accept only the IP ranges configured on the key (your own
public IP). Check the setup with `cd services && node src/cli.ts nora`, then `make redeploy` before a demo so
mock and sandbox records do not mix.

Flow in `offchain.ts` (`NoraSandbox`): `POST /v2/intents/onramp` (amount, destination wallet, unique
`clientReference`, idempotency key) → poll `GET /v2/intents/:id` until `completed` (the sandbox simulates the
Pix) → mint tx hash from `metadata.mintTxSignature` (fallback: Transfer logs on Base Sepolia) → relay into the
vault with `TestBRS.mintForPix`, keyed by the Pix txid. Redemption (burn → Pix out) is still simulated locally.

Only the wallet owner (the machine holding the original mnemonic) can register new wallets or sign grants
(`nora register-wallet`, `nora grant`; the grant costs a tiny amount of Base Sepolia test ETH, from the
Coinbase Developer Platform faucet).

## 7. Conventions

- TypeScript runs through Node's type stripping (`erasableSyntaxOnly`): no `enum`, no constructor parameter
  properties, no namespaces; import local files with the `.ts` extension.
- No code comments: the codebase is comment-free; explain in docs or commit messages instead.
- Secrets live only in `.env` (gitignored, mode 600): `LEASECHAIN_MNEMONIC`, `NORA_API_KEY`. Never print,
  log, commit or paste them into issues or chats. Lab keys only; never reuse them for anything real.
- Keep `docs/TRACEABILITY.md` in sync when a white-paper item or failure path changes.
- Plain commit messages without tool or AI attribution trailers.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| `make doctor` reports the wrong `forge` | Install Foundry with `foundryup`; the Makefile prefers `~/.foundry/bin/forge` |
| `make up` times out waiting for blocks | `docker compose -f network/docker-compose.yml logs rpc val-leasechain`; first start after a long pause can take a minute while RocksDB opens |
| Besu permission errors on `network/nodes` | The network was generated by another user: `make clean-chain && make up` |
| `fetch failed` / `other side closed` on deploy | RPC not ready yet; rerun `make deploy` once `make up` reports ready |
| Port 8645 or 4100 in use | Another LeaseChain network or dashboard is running; stop it (`make down`) |
| Nora `401`/`403` | Key expired or your IP is not on the key's allowlist: create a new key or edit its IP access |
| Nora `409 WHITELISTER_NOT_PROVISIONED` | Wrong organization or chain; the group org is INE5458 on `base` |
| Demo stops at the payment step in sandbox mode | Check internet access, `node src/cli.ts nora`, and that `NORA_WALLET` is the active wallet |
| Want a clean slate | `make redeploy` (same chain) or `make clean-chain` (new chain) |
