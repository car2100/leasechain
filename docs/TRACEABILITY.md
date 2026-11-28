# Traceability: what we promised → what the prototype does

Sources: PD1 canvases (Blockchain Canvas, BMC), PD2 Technical White Paper (sections cited), professor's
feedback on PD1 and PD2. Status: **done**, **simplified** (same behaviour, lighter technology),
**not in prototype**.

## PD3 demonstration requests

| Request | Status | Evidence |
|---|---|---|
| PD1: contract creation | done | step `offer`; `SubscriptionManager.createOffer` |
| PD1: confirmation by two independent organizations | done | customer EIP-712 acceptance + inspector delivery attestation before `activate`; FIDC acceptance of the assignment |
| PD1: a payment | done | Pix → `TestBRS.mintForPix` → `SettlementVault.onBRSMinted` → `release` |
| PD1: disputed or corrected vehicle event | done | steps `dispute1`, `correct1`, `resolve1` |
| PD2: multi-party contract event | done | Act 1 (3 organizations, 3 keys, gateway relays) |
| PD2: conflicting or unauthorized update | done | Act 3 — five cases, mined and rejected by every validator |
| PD2: settlement reconciliation | done | `services/src/reconcile.ts`, steps `pay1`, `reconcileMint`, `reinvoice1`, `reconcile`, extras |
| PD2: funding savings and partnership assumptions as scenarios | done | `scenarios/unit_economics.py`, dashboard “Scenarios” |

## Failure and reconciliation paths

| Failure | Detected by | Repair path |
|---|---|---|
| Issuer received the Pix but the mint failed | reconciliation `PIX_NOT_MINTED` | retry (safe: `DuplicatePix` makes the Pix id single-use) |
| Issuer webhook delivered twice | `TestBRS.mintForPix` reverts `DuplicatePix` | none needed |
| Pix arrives before the period is billed | `SettlementVault` reverts `PeriodNotBilled` (mint does not happen) | retry after closing the period |
| Customer pays twice / pays after settlement | `OVERPAID` / `LatePaymentRefunded` | excess refunded on-chain at release / immediately |
| Customer pays less | `UNDERPAID`; `release` reverts `Underpaid` | customer pays the difference |
| Release attempted inside the dispute window | `DisputeWindowOpen` | wait |
| Legal invoice not issued | `INVOICE_NOT_ANCHORED`; `release` reverts `InvoiceNotAnchored` | operator issues and anchors the invoice |
| Charge corrected after a dispute | `INVOICE_STALE` (invoice hash cleared by `recompute`) | operator issues corrected invoice R1 and anchors it |
| Invoice file edited after anchoring | `INVOICE_TAMPERED` (SHA-256 ≠ anchored hash) | anchored version is authoritative; restore from backup |
| Correction larger than the amount held, already paid out | `CREDIT_DUE` (`Dispute.creditDue`) | operator issues a credit note / deducts from next invoice |
| On-chain credit unknown to the issuer | `ORPHAN_CREDIT` | freeze, escalate to issuer |
| BRS supply ≠ issuer reserve | `RESERVE_MISMATCH` | halt minting |
| Redemption burned but not paid out | `PAYOUT_PENDING` | issuer pays out (auto-repair) |
| Nora intent expires, fails or is refunded (sandbox) | status polling stops the step with the intent's status | create a new charge |
| Nora minted on Base Sepolia but the relay to the vault failed | reconciliation `PIX_NOT_MINTED` | retry relay (safe: `DuplicatePix`) |
| BRS credited on the LeaseChain network exceeds the wallet's BRS on Base Sepolia | `BACKING_SHORT` | halt the relay; compare Nora intents with the wallet's transfers |
| One validator offline | network keeps finalizing (3 of 4) | restart; node re-syncs |

## White paper → implementation

| WP section | Promise | Status | Where / note |
|---|---|---|---|
| §6 | Besu QBFT, 4 validators of 4 organizations, immediate finality | done | `network/` (4 validators on one host; organizations simulated) |
| §6 | Node allowlist, zero gas, 2 s blocks | done | `docker-compose.yml`, `genesis.json` |
| §6 | 60 s empty-block period | simplified | 10 s in the lab so the dashboard visibly advances |
| §6 | Role registry checked by every contract | done | `RoleRegistry`, `Permissioned` |
| §6 / §11.1 | Validators added/removed by QBFT vote | not in prototype | — |
| §7 | 8 contracts with the listed responsibilities | done | names match the white paper |
| §7 | State machine Offered → Accepted → Active → Ended, InDispute | done | `SubscriptionManager` |
| §7 | Suspended (late payment), Renewed | not in prototype | late payment shows as `UNDERPAID` |
| §7 | Amendments need both parties' signatures | done | `amend` + optimistic version check |
| §7 | Assignment: operator assigns, customer acknowledges, fund accepts; second assignment reverts | done | `ReceivablesRegistry` |
| §7 | charge = F + max(0, ΔO − A)·r + ΣS, integers in centavos | done without ΣS | extra charges approved by the customer not implemented |
| §8 | No personal data on-chain; salted VIN hash; documents by hash | done | |
| §8 | Encrypted PostgreSQL + S3 off-chain | simplified | JSON files in `services/data/` |
| §9 | BRS minted by authorized minter per Pix into the vault, holders restricted, redemption by Pix | done (mock) | `TestBRS`, Nora mock |
| §9 | Real Nora integration | done (sandbox) | onramp intent, status polling, mint lookup on Base Sepolia, relay into the vault, `BACKING_OK` against the wallet's Base Sepolia balance; redemption still simulated; `docs/NORA.md` |
| §10 | EIP-712 attestations, role per event type, monotonic odometer, signed corrections, revocation | done | `AttestationRegistry` |
| §10 | Second source for money-relevant facts (damage) | not in prototype | |
| §11 | Replay protection (chainId, contract, nonce), ReentrancyGuard, checked arithmetic | done | `SignedActions`, vault |
| §11 | 3-of-4 multisig + 48 h timelock, emergency pause | not in prototype | single `GOVERNOR` key |
| §11 | Disputes hold only the disputed amount | done | |
| §5 | Gateway relays, never holds keys | simplified | relay is real; all keys live in one process for the demo |
| §5 | Passkey device keys, SSO, HSM/KMS | not in prototype | |
| §5 | NestJS, Next.js portal, PostgreSQL read model | simplified | plain Node/TS service, static dashboard, in-memory rebuildable index |
| §5 | Prometheus, Grafana, block explorer | not in prototype | Besu metrics enabled on every node |
| §5 | UUPS proxy, Pausable, Slither | not in prototype | |
| §12 | Caliper throughput measurement | not in prototype | |
| §15 | Python unit-economics model in the project | done | reproduces every figure of §15 |
| §16 | Prototype: “4 nodes; contract, two sign-offs, payment, corrected reading” | done | |
