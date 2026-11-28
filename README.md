# LeaseChain — PD3 prototype

Shared, verifiable contracts and programmable settlement for B2B vehicle subscriptions.
INE5458 Blockchain and Cryptocurrency Technologies (UFSC, 2026.2), Group 10.

> **Test environment only.** All organizations are fictitious, the settlement token is a local
> stand-in for Nora Finance's BRS (`TestBRS`), and nothing has real value or legal effect.

## What the prototype demonstrates

| Requested in feedback | Where it is shown | Contract test |
|---|---|---|
| Contract creation (PD1) / multi-party contract event (PD2) | Act 1: operator offers → customer signs the exact terms hash (EIP-712, relayed by the gateway) → independent inspector attests delivery → activation | `test_MultiPartyActivation` |
| Confirmation by two independent organizations (PD1) | Customer and inspector sign with their own keys; FIDC accepts the receivable assignment (3 sign-offs) | `test_PaymentReleasedToFundAfterAssignment` |
| Conflicting or unauthorized update (PD2) | Act 3: workshop reports odometer, gateway forges customer signature, double assignment of rents, two amendments on the same version, unregistered account — each **mined and rejected** | `test_Unauthorized_*`, `test_Conflicting_*` |
| A payment (PD1) | Pix → issuer mints BRS into the vault (keyed by the Pix id) → release splits fee to LeaseChain and rent to the current receivable owner (the FIDC) | `test_PaymentReleasedToFundAfterAssignment` |
| Disputed or corrected vehicle event (PD1) | Act 4: telematics reading disputed, only the disputed R$ 300 is held, inspector supersedes the reading (both stay on the ledger), charge recomputed, R$ 300 refunded | `test_DisputedReadingCorrected_PartialSettlementAndRefund` |
| Settlement reconciliation; failure and reconciliation paths for payments and legally authoritative records (PD2) | Act 4–5 + extras: mint failure → retry (idempotent), duplicate webhook rejected, overpayment refunded, underpayment blocks release, release blocked without anchored legal invoice, stale invoice after correction, tampered invoice detected, issuer reserve = BRS supply | `test_Reconciliation_*`, `testFuzz_ValueIsConserved` |
| Funding savings and partnership assumptions as scenarios (PD2) | Dashboard “Scenarios” tab and `scenarios/unit_economics.py` | — |

Failure → detection → repair paths are listed in [docs/TRACEABILITY.md](docs/TRACEABILITY.md#failure-and-reconciliation-paths).

## Architecture (as built)

```
 web dashboard (demo console)  ──HTTP──▶  services/ (Node 22, TypeScript, viem)
                                            ├─ gateway: relays EIP-712 signatures it cannot produce
                                            ├─ indexer: event timeline, rebuildable from the chain
                                            ├─ reconciliation: issuer ledger × legal invoices × chain
                                            └─ Nora adapter: local mock or Nora sandbox API (docs/NORA.md)
                                                     │ JSON-RPC
 Hyperledger Besu 26.9 · QBFT · chainId 2026 · zero gas · node allowlist
   val-leasechain   val-operator   val-fidc   val-nora   (+ rpc node, non-validator)
                                                     │
 Solidity 0.8.25 (OpenZeppelin 5.1): RoleRegistry · PlanRegistry · SubscriptionManager ·
 AttestationRegistry · BillingEngine · ReceivablesRegistry · SettlementVault · DisputeManager · TestBRS
```

Only hashes and pseudonymous identifiers go on-chain (salted VIN hash, contract/invoice/evidence
hashes). Legal invoices and the issuer's Pix ledger are off-chain records the reconciliation compares
with the ledger.

## Run it

Prerequisites: Docker + Compose v2, Node ≥ 22.18 (runs `.ts` directly), Foundry, Python 3, git, curl.
Windows: run everything inside WSL2 with Docker Desktop's WSL integration. `make doctor` checks all of it.

```bash
git clone --recurse-submodules https://github.com/car2100/leasechain.git && cd leasechain
make setup        # doctor + submodules + npm ci + keys/genesis + 4 validators and RPC (127.0.0.1:8645) + deploy
make dashboard    # http://127.0.0.1:4100  — run the story step by step
make demo         # …or run the whole story in the terminal
make test         # 28 contract tests (scenarios + fuzz)
make scenarios    # unit-economics scenarios
```

No account or `.env` is needed: by default the Nora issuer is a local mock. The real Nora sandbox is optional
(`NORA_MODE=sandbox`, see [docs/NORA.md](docs/NORA.md) and `.env.example`).

“New deployment” in the dashboard (or `make redeploy`) deploys a fresh suite on the same chain, so the
story can be recorded again from step 1. `make clean-chain` wipes the chain. No Docker? `make anvil` in one
terminal and `make anvil-demo` in another runs the same flow on a single-node dev chain.

Working with an AI coding agent: [AGENTS.md](AGENTS.md) explains the layout, modes, conventions and
troubleshooting.

## Repository

```
contracts/   Foundry project: src/ (9 contracts), test/ (scenarios, conservation fuzz)
network/     setup.sh (besu operator generate-blockchain-config) + docker-compose.yml
services/    gateway, indexer, reconciliation, Nora adapter (mock or sandbox), demo steps, HTTP server
web/         dashboard (static HTML/JS, no build)
scenarios/   unit_economics.py — Section 15 of the white paper, with sensitivity
docs/        traceability (white paper → code, failure paths), Nora integration
scripts/     doctor.sh (prerequisite check)
```

## Status of the Nora integration

Nora Finance opened a test-only sandbox for the group. `NORA_MODE=sandbox` replaces the local issuer mock with
`NoraSandbox` (`services/src/offchain.ts`): each payment becomes a real sandbox onramp intent, the gateway polls its
status, finds the BRS mint on Base Sepolia and relays the same amount into the settlement vault, keyed by the Pix
txid. Reconciliation then compares Nora's intents, the LeaseChain network and the wallet's BRS balance on Base
Sepolia. Verified end to end against the real sandbox on 2026-11-27; redemption is still simulated locally. Setup and details:
[docs/NORA.md](docs/NORA.md).

## Known limits

Single governor key instead of the 3-of-4 multisig with 48 h timelock; all organization keys run in one
process (production: each organization's KMS/HSM or user passkey); off-chain records are JSON files,
not encrypted PostgreSQL/S3; no upgradeable proxy, pause, block explorer, monitoring stack or Caliper
benchmark. Full list in [docs/TRACEABILITY.md](docs/TRACEABILITY.md).
