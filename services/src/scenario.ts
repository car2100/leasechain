import { readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { keccak256, toBytes, encodeAbiParameters, type Hex } from "viem";
import { config, brl, NORA_CHAINS } from "./config.ts";
import { send, read, signTyped, client, account, loadDeployment, type TxResult } from "./chain.ts";
import { nora, issueInvoice, tamperInvoice, dataDir, listInvoices, pixRef, pixRefToE2e, type PixPayment } from "./offchain.ts";
import { reconcile } from "./reconcile.ts";
import { actorByAddress } from "./state.ts";

const run = promisify(execFile);
const nonce = () => BigInt("0x" + randomBytes(8).toString("hex"));
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 3600);
const doc = (name: string): Hex => keccak256(toBytes(name));

interface Ctx { [k: string]: any }
const ctxFile = () => join(dataDir(), "scenario.json");
export const loadCtx = (): Ctx => (existsSync(ctxFile()) ? JSON.parse(readFileSync(ctxFile(), "utf8")) : { done: {} });
const saveCtx = (c: Ctx) => writeFileSync(ctxFile(), JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

export interface StepResult { ok: boolean; lines: string[]; txs: TxResult[] }
export interface Step {
  id: string;
  act: string;
  title: string;
  who: string;
  expect: "success" | "rejected";
  explain: string;
  run: (c: Ctx, log: (s: string) => void, txs: TxResult[]) => Promise<void>;
}

const PLAN = {
  monthlyFee: 2_169_00n, allowanceKm: 1_500n, excessRate: 50n, termMonths: 24n,
  disputeWindow: BigInt(config.disputeWindowSeconds), platformFee: 35_00n,
};

const TYPES = {
  Accept: [{ name: "subId", type: "uint256" }, { name: "termsHash", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  Amend: [{ name: "subId", type: "uint256" }, { name: "newTermsHash", type: "bytes32" }, { name: "expectedVersion", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  Attest: [{ name: "subId", type: "uint256" }, { name: "kind", type: "uint8" }, { name: "period", type: "uint256" }, { name: "value", type: "uint256" }, { name: "evidenceHash", type: "bytes32" }, { name: "supersedes", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  Acknowledge: [{ name: "assignmentId", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  OpenDispute: [{ name: "subId", type: "uint256" }, { name: "period", type: "uint256" }, { name: "attestationId", type: "uint256" }, { name: "amount", type: "uint256" }, { name: "evidenceHash", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
};
const KIND = { Delivery: 1, Odometer: 2, Maintenance: 3, Claim: 4, Return: 5 } as const;

function must(r: TxResult, txs: TxResult[], log: (s: string) => void, what: string): TxResult {
  txs.push(r);
  if (!r.ok) throw new Error(`${what} failed: ${r.error}`);
  log(`✔ ${what} — block ${r.block}, tx ${r.hash?.slice(0, 14)}…`);
  return r;
}
const KIND_NAMES = ["None", "Delivery", "Odometer", "Maintenance", "Claim", "Return"];
function pretty(err = ""): string {
  let out = err.replace(/0x[0-9a-fA-F]{40}/g, (a) => actorByAddress(a) ?? a);
  if (out.startsWith("IssuerNotAuthorized")) out = out.replace(/, (\d+)\)$/, (_m, k) => `, ${KIND_NAMES[Number(k)] ?? k})`);
  if (out.startsWith("DuplicatePix")) out = out.replace(/0x[0-9a-fA-F]{64}/, (h) => `"${nora.ledger().pix.find((p) => pixRef(p.e2eId).toLowerCase() === h.toLowerCase())?.e2eId ?? pixRefToE2e(h as Hex)}"`);
  return out;
}

function rejected(r: TxResult, txs: TxResult[], log: (s: string) => void, expected: string) {
  txs.push(r);
  if (r.ok) throw new Error(`expected rejection ${expected} but the transaction succeeded`);
  log(`✖ rejected by the contract: ${pretty(r.error)}${r.block ? ` — recorded in block ${r.block}, tx ${r.hash?.slice(0, 14)}…` : ""}`);
  if (!r.error?.startsWith(expected)) throw new Error(`unexpected error ${r.error} (expected ${expected})`);
}

async function attest(issuer: "inspector" | "telematics" | "workshop", subId: bigint, kind: number, period: bigint, value: bigint, evidence: string, supersedes = 0n, recordRejection = false) {
  const a = { subId, kind, period, value, evidenceHash: doc(evidence), supersedes, nonce: nonce(), deadline: deadline() };
  const sig = await signTyped(issuer, "AttestationRegistry", "Attest", TYPES.Attest, a);
  return send("gateway", "AttestationRegistry", "attest", [a, account(issuer).address, sig], { recordRejection });
}

async function amendSigs(subId: bigint, terms: typeof PLAN, docHash: Hex, version: bigint, operatorSigner: "operator" = "operator", customerSigner: "customer" | "operator" = "customer") {
  const newTermsHash = await read<Hex>("SubscriptionManager", "previewTermsHash", [subId, terms, docHash]);
  const dl = deadline();
  const on = nonce(), cn = nonce();
  const os = await signTyped(operatorSigner, "SubscriptionManager", "Amend", TYPES.Amend, { subId, newTermsHash, expectedVersion: version, nonce: on, deadline: dl });
  const cs = await signTyped(customerSigner, "SubscriptionManager", "Amend", TYPES.Amend, { subId, newTermsHash, expectedVersion: version, nonce: cn, deadline: dl });
  return [subId, terms, docHash, version, dl, on, os, cn, cs] as const;
}

async function waitWindow(subId: bigint, period: bigint, log: (s: string) => void) {
  const st: any = await read("SettlementVault", "getSettlement", [subId, period]);
  const s: any = await read("SubscriptionManager", "getSubscription", [subId]);
  const until = Number(st.lastPaidAt) + Number(s.terms.disputeWindow);
  const pc = await client();
  let now = Number((await pc.getBlock()).timestamp);
  if (now < until) log(`… dispute window open until block time ${until} (${until - now}s); waiting`);
  while (now < until + 1) {
    await new Promise((r) => setTimeout(r, 1000));
    now = Number((await pc.getBlock()).timestamp);
  }
}

async function closeAndInvoice(c: Ctx, period: bigint, log: (s: string) => void, txs: TxResult[]) {
  const subId = BigInt(c.subId);
  const r = must(await send("operator", "BillingEngine", "closePeriod", [subId, period]), txs, log, `operator closes period ${period}`);
  const ch: any = await read("BillingEngine", "chargeOf", [subId, period]);
  log(`  charge = ${brl(ch.base)} + max(0, ${ch.odoEnd} − ${ch.odoStart} − 1,500 km) × R$ 0.50 = ${brl(ch.amount)}  (${ch.excessKm} km excess)`);
  const inv = issueInvoice({ subId: Number(subId), period: Number(period), revision: Number(ch.revision), amount: ch.amount, base: ch.base, excessKm: ch.excessKm, excessAmount: ch.excessAmount });
  log(`  legal invoice ${inv.invoice.number} issued off-chain (operator ERP), SHA-256 ${inv.hash.slice(0, 18)}…`);
  must(await send("operator", "BillingEngine", "anchorInvoice", [subId, period, inv.hash]), txs, log, "invoice hash anchored on the ledger");
  return { r, ch };
}

const SANDBOX = nora.mode === "sandbox";
const NORA_CHAIN = NORA_CHAINS[config.noraChain] ?? { label: config.noraChain, explorer: "" };
const noraStatus = (log: (s: string) => void) => (s: string) => log(`  Nora intent → ${s}`);
function logNoraMint(p: PixPayment, log: (s: string) => void) {
  if (!p.intentId) return;
  log(`  Nora intent ${p.intentId} completed; Pix txid ${p.e2eId}`);
  log(p.chainMintTx
    ? `  BRS minted on ${NORA_CHAIN.label}: ${NORA_CHAIN.explorer}/tx/${p.chainMintTx}`
    : `  BRS mint on ${NORA_CHAIN.label} not found in recent blocks (balance is still checked by reconciliation)`);
}

export const STEPS: Step[] = [
  {
    id: "plan", act: "1 · Contract creation", title: "Operator publishes a subscription plan", who: "Frota Sul (operator)", expect: "success",
    explain: "R$ 2,169/month, 1,500 km/month, R$ 0.50 per excess km, 24 months, LeaseChain fee R$ 35 per period.",
    async run(c, log, txs) {
      const r = must(await send("operator", "PlanRegistry", "publishPlan", [PLAN]), txs, log, "plan published");
      c.planId = String(r.result);
    },
  },
  {
    id: "offer", act: "1 · Contract creation", title: "Operator offers the contract to the customer", who: "Frota Sul (operator)", expect: "success",
    explain: "Only hashes go on-chain: salted VIN hash and the SHA-256 of the contract PDF. Personal data stays off-chain.",
    async run(c, log, txs) {
      const r = must(await send("operator", "SubscriptionManager", "createOffer", [BigInt(c.planId), account("customer").address, doc("salt-7f3a|VIN-FICTICIO-9BWZZZ377VT004251"), doc("contract-FS-0001-v1.pdf")]), txs, log, "offer created");
      c.subId = String(r.result);
      log(`  subscription #${c.subId}, terms hash ${(await read<Hex>("SubscriptionManager", "termsHashOf", [BigInt(c.subId)])).slice(0, 18)}…`);
    },
  },
  {
    id: "accept", act: "1 · Contract creation", title: "Customer signs the exact terms (EIP-712), gateway relays", who: "Logística Litoral (customer)", expect: "success",
    explain: "The customer signs on its own device; the LeaseChain gateway submits the transaction but cannot sign for the customer.",
    async run(c, log, txs) {
      const subId = BigInt(c.subId);
      const termsHash = await read<Hex>("SubscriptionManager", "termsHashOf", [subId]);
      const n = nonce(), dl = deadline();
      const sig = await signTyped("customer", "SubscriptionManager", "Accept", TYPES.Accept, { subId, termsHash, nonce: n, deadline: dl });
      log(`  customer signature ${sig.slice(0, 18)}… over terms ${termsHash.slice(0, 18)}…`);
      must(await send("gateway", "SubscriptionManager", "accept", [subId, termsHash, n, dl, sig]), txs, log, "acceptance recorded (submitted by gateway, signed by customer)");
    },
  },
  {
    id: "delivery", act: "1 · Contract creation", title: "Independent inspector attests delivery (odometer 10,000 km)", who: "Vistoria SC (inspector)", expect: "success",
    explain: "A third organization signs the delivery inspection; the evidence (photos, checklist) stays off-chain, only its hash goes on-chain.",
    async run(c, log, txs) {
      const r = must(await attest("inspector", BigInt(c.subId), KIND.Delivery, 0n, 10_000n, "delivery-inspection-photos.zip"), txs, log, "delivery attested");
      c.deliveryAtt = String(r.result);
    },
  },
  {
    id: "activate", act: "1 · Contract creation", title: "Operator activates the contract", who: "Frota Sul (operator)", expect: "success",
    explain: "Activation requires the customer's acceptance and the inspector's delivery attestation: a multi-party contract event.",
    async run(c, log, txs) {
      must(await send("operator", "SubscriptionManager", "activate", [BigInt(c.subId), BigInt(c.deliveryAtt)]), txs, log, "contract ACTIVE");
    },
  },
  {
    id: "assign", act: "2 · Receivable sold to the FIDC", title: "Operator assigns the 24 monthly rents to the FIDC", who: "Frota Sul (operator)", expect: "success",
    explain: "First of three sign-offs: operator assigns, customer acknowledges (Civil Code art. 290), fund accepts.",
    async run(c, log, txs) {
      const r = must(await send("operator", "ReceivablesRegistry", "assign", [BigInt(c.subId), 1n, 24n, account("fund").address]), txs, log, "assignment proposed");
      c.assignmentId = String(r.result);
    },
  },
  {
    id: "acknowledge", act: "2 · Receivable sold to the FIDC", title: "Customer acknowledges the assignment (EIP-712)", who: "Logística Litoral (customer)", expect: "success",
    explain: "Debtor notice on-chain: from now on the customer pays only through the vault, which routes rents to the fund.",
    async run(c, log, txs) {
      const assignmentId = BigInt(c.assignmentId), n = nonce(), dl = deadline();
      const sig = await signTyped("customer", "ReceivablesRegistry", "Acknowledge", TYPES.Acknowledge, { assignmentId, nonce: n, deadline: dl });
      must(await send("gateway", "ReceivablesRegistry", "acknowledge", [assignmentId, n, dl, sig]), txs, log, "assignment acknowledged by customer");
    },
  },
  {
    id: "fundAccept", act: "2 · Receivable sold to the FIDC", title: "FIDC accepts — it now owns the rents", who: "FIDC administrator", expect: "success",
    explain: "The fund verified on its own node: two-party activation, independent delivery, exactly one owner of these rents.",
    async run(c, log, txs) {
      must(await send("fund", "ReceivablesRegistry", "accept", [BigInt(c.assignmentId)]), txs, log, "assignment ACTIVE");
      log(`  owner of period 1 rent: ${(await read<string>("ReceivablesRegistry", "ownerOf", [BigInt(c.subId), 1n])) === account("fund").address ? "FIDC" : "operator"}`);
    },
  },
  {
    id: "attackWorkshop", act: "3 · Unauthorized / conflicting updates", title: "Workshop tries to report the odometer", who: "Oficina (workshop)", expect: "rejected",
    explain: "Roles are enforced by the contract: odometer readings only from telematics or inspectors.",
    async run(c, log, txs) {
      rejected(await attest("workshop", BigInt(c.subId), KIND.Odometer, 1n, 10_900n, "workshop-note.jpg", 0n, true), txs, log, "IssuerNotAuthorized");
    },
  },
  {
    id: "attackForgery", act: "3 · Unauthorized / conflicting updates", title: "Gateway tries to raise the fee with only the operator's signature", who: "LeaseChain gateway", expect: "rejected",
    explain: "An amendment needs both parties' signatures. The relayer puts an operator-made signature in the customer's slot.",
    async run(c, log, txs) {
      const s: any = await read("SubscriptionManager", "getSubscription", [BigInt(c.subId)]);
      const terms = { ...PLAN, monthlyFee: 2_400_00n };
      const args = await amendSigs(BigInt(c.subId), terms, doc("amendment-fee-increase.pdf"), BigInt(s.version), "operator", "operator");
      rejected(await send("gateway", "SubscriptionManager", "amend", args as any, { recordRejection: true }), txs, log, "InvalidSigner");
    },
  },
  {
    id: "attackDoubleAssign", act: "3 · Unauthorized / conflicting updates", title: "Operator tries to sell the same rents to another fund", who: "Frota Sul (operator)", expect: "rejected",
    explain: "Double assignment of receivables is a known fraud pattern; on the network, the second assignment reverts.",
    async run(c, log, txs) {
      rejected(await send("operator", "ReceivablesRegistry", "assign", [BigInt(c.subId), 6n, 12n, account("fundB").address], { recordRejection: true }), txs, log, "AlreadyAssigned");
    },
  },
  {
    id: "conflictAmend", act: "3 · Unauthorized / conflicting updates", title: "Two amendments negotiated in parallel on version 1", who: "operator + customer", expect: "rejected",
    explain: "A (extend to 36 months) and B (discount to R$ 2,050) are both fully signed against version 1. A lands; B is stale and must be re-signed.",
    async run(c, log, txs) {
      const subId = BigInt(c.subId);
      const s: any = await read("SubscriptionManager", "getSubscription", [subId]);
      const v = BigInt(s.version);
      const a = await amendSigs(subId, { ...PLAN, termMonths: 36n }, doc("amendment-A-extension.pdf"), v);
      const b = await amendSigs(subId, { ...PLAN, monthlyFee: 2_050_00n }, doc("amendment-B-discount.pdf"), v);
      log(`  both amendments signed by operator and customer against version ${v}`);
      must(await send("gateway", "SubscriptionManager", "amend", a as any), txs, log, `amendment A applied → version ${v + 1n}`);
      rejected(await send("gateway", "SubscriptionManager", "amend", b as any, { recordRejection: true }), txs, log, "StaleVersion");
    },
  },
  {
    id: "attackOutsider", act: "3 · Unauthorized / conflicting updates", title: "Unregistered account tries to write a reading", who: "unknown account", expect: "rejected",
    explain: "Even if a transaction reaches a block, an account outside the role registry cannot change state.",
    async run(c, log, txs) {
      const a = { subId: BigInt(c.subId), kind: KIND.Odometer, period: 1n, value: 10_100n, evidenceHash: doc("x"), supersedes: 0n, nonce: nonce(), deadline: deadline() };
      const sig = await signTyped("telematics", "AttestationRegistry", "Attest", TYPES.Attest, a);
      rejected(await send("outsider", "AttestationRegistry", "attest", [a, account("telematics").address, sig], { recordRejection: true }), txs, log, "NotMember");
    },
  },
  {
    id: "odometer1", act: "4 · Payment, dispute and correction", title: "Telematics reports end-of-month odometer: 12,100 km", who: "TeleKm (telematics)", expect: "success",
    explain: "2,100 km driven against a 1,500 km allowance. (The device counted a tow-truck transport: the customer will dispute.)",
    async run(c, log, txs) {
      const r = must(await attest("telematics", BigInt(c.subId), KIND.Odometer, 1n, 12_100n, "telematics-log-2026-11.csv"), txs, log, "reading attested");
      c.odo1Att = String(r.result);
    },
  },
  {
    id: "close1", act: "4 · Payment, dispute and correction", title: "Operator closes period 1 and issues the legal invoice", who: "Frota Sul (operator)", expect: "success",
    explain: "Every validator computes the same charge. The invoice (legal debt) is issued off-chain; its hash is anchored on-chain.",
    async run(c, log, txs) {
      await closeAndInvoice(c, 1n, log, txs);
    },
  },
  {
    id: "pay1", act: "4 · Payment, dispute and correction",
    title: SANDBOX ? "Customer pays by Pix through Nora's sandbox — the relay to the vault fails" : "Customer pays by Pix — the issuer's mint fails",
    who: SANDBOX ? "customer → Nora sandbox" : "customer → Nora", expect: "rejected",
    explain: SANDBOX
      ? `Nora's sandbox creates the Pix charge, simulates the payment and mints BRS on ${NORA_CHAIN.label}. The relay that credits the vault on the LeaseChain network times out (simulated): backed, but not in the vault — a reconciliation case.`
      : "Nora receives the reais but its minter times out (simulated). Money is at the issuer, nothing on-chain: a reconciliation case.",
    async run(c, log, txs) {
      const ch: any = await read("BillingEngine", "chargeOf", [BigInt(c.subId), 1n]);
      const o = await nora.createOnRamp(Number(c.subId), 1, Number(ch.amount));
      log(`  on-ramp ${o.id}: Pix ${brl(o.amountCents)} (BR Code ${o.brCode.slice(0, 28)}…)`);
      const { pix, txs: t } = await nora.simulatePix(o.id, Number(ch.amount), { failMint: true, onStatus: noraStatus(log) });
      txs.push(...t);
      c.pix1 = pix.e2eId;
      logNoraMint(pix, log);
      log(`  Pix ${pix.e2eId} received by issuer; vault credit: ${pix.status} (${pix.lastError})`);
      const rep = await reconcile();
      for (const f of rep.findings.filter((x) => x.code === "PIX_NOT_MINTED")) log(`⚠ reconciliation: ${f.code} — ${f.message}`);
    },
  },
  {
    id: "reconcileMint", act: "4 · Payment, dispute and correction",
    title: SANDBOX ? "Reconciliation retries the relay; a duplicate delivery is rejected" : "Reconciliation retries the mint; a duplicate webhook is rejected",
    who: SANDBOX ? "reconciliation job + Nora bridge" : "reconciliation job + Nora", expect: "success",
    explain: "Retry is safe: a Pix id can be minted only once. The issuer's duplicate webhook is executed on-chain and rejected.",
    async run(c, log, txs) {
      const rep = await reconcile({ fix: true });
      for (const r of rep.repairs) log(`  repair: ${r}`);
      const p = nora.ledger().pix.find((x) => x.e2eId === c.pix1)!;
      if (p.status !== "MINTED") throw new Error("mint retry failed");
      log(`✔ ${brl(p.amountCents)} BRS minted into the vault for Pix ${p.e2eId}`);
      const data = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [BigInt(c.subId), 1n]);
      const vault = loadDeployment()!.contracts.SettlementVault;
      const r = await send("nora", "TestBRS", "mintForPix", [vault, BigInt(p.amountCents), pixRef(p.e2eId), data], { recordRejection: true });
      rejected(r, txs, log, "DuplicatePix");
    },
  },
  {
    id: "dispute1", act: "4 · Payment, dispute and correction", title: "Customer disputes the R$ 300 excess (EIP-712 + GPS evidence hash)", who: "Logística Litoral (customer)", expect: "success",
    explain: "Only the disputed amount is held; the rest of the payment will settle normally.",
    async run(c, log, txs) {
      const d = { subId: BigInt(c.subId), period: 1n, attestationId: BigInt(c.odo1Att), amount: 300_00n, evidenceHash: doc("customer-gps-and-tow-receipt.pdf"), nonce: nonce(), deadline: deadline() };
      const sig = await signTyped("customer", "DisputeManager", "OpenDispute", TYPES.OpenDispute, d);
      const r = must(await send("gateway", "DisputeManager", "openDispute", [d, account("customer").address, sig]), txs, log, "dispute opened, R$ 300.00 held");
      c.disputeId = String(r.result);
    },
  },
  {
    id: "release1", act: "4 · Payment, dispute and correction", title: "After the dispute window: release the undisputed part", who: "Frota Sul (operator)", expect: "success",
    explain: "The vault pays LeaseChain's fee and the rent to the current receivable owner — the FIDC — and keeps the R$ 300 held.",
    async run(c, log, txs) {
      await waitWindow(BigInt(c.subId), 1n, log);
      must(await send("operator", "SettlementVault", "release", [BigInt(c.subId), 1n]), txs, log, "settlement released");
      const st: any = await read("SettlementVault", "getSettlement", [BigInt(c.subId), 1n]);
      log(`  → ${actorByAddress(st.rentRecipient)} ${brl(st.toOwner)}, → LeaseChain ${brl(st.toPlatform)}, held ${brl(st.held)}`);
    },
  },
  {
    id: "correct1", act: "4 · Payment, dispute and correction", title: "Inspector supersedes the reading with 11,450 km", who: "Vistoria SC (inspector)", expect: "success",
    explain: "A signed correction, never an edit: the 12,100 km reading stays on the ledger, marked as superseded.",
    async run(c, log, txs) {
      const r = must(await attest("inspector", BigInt(c.subId), KIND.Odometer, 1n, 11_450n, "inspection-report-odometer.pdf", BigInt(c.odo1Att)), txs, log, "correction attested");
      c.corrAtt = String(r.result);
    },
  },
  {
    id: "resolve1", act: "4 · Payment, dispute and correction", title: "Inspector resolves the dispute: Corrected", who: "Vistoria SC (inspector / mediator)", expect: "success",
    explain: "The charge is recomputed from the corrected reading and the held R$ 300 goes back to the customer.",
    async run(c, log, txs) {
      must(await send("inspector", "DisputeManager", "resolve", [BigInt(c.disputeId), 3, doc("mediation-decision.pdf")]), txs, log, "dispute resolved (Corrected)");
      const ch: any = await read("BillingEngine", "chargeOf", [BigInt(c.subId), 1n]);
      log(`  new charge ${brl(ch.amount)} (revision ${ch.revision}); R$ 300.00 refunded to customer`);
      const rep = await reconcile();
      for (const f of rep.findings.filter((x) => x.level !== "ok" && x.level !== "info")) log(`⚠ reconciliation: ${f.code} — ${f.message}`);
    },
  },
  {
    id: "reinvoice1", act: "4 · Payment, dispute and correction", title: "Operator re-issues the corrected legal invoice", who: "Frota Sul (operator)", expect: "success",
    explain: "The legally authoritative record follows the ledger: corrected invoice R1 supersedes the first one; its hash is anchored.",
    async run(c, log, txs) {
      const subId = BigInt(c.subId);
      const ch: any = await read("BillingEngine", "chargeOf", [subId, 1n]);
      const inv = issueInvoice({ subId: Number(subId), period: 1, revision: Number(ch.revision), amount: ch.amount, base: ch.base, excessKm: ch.excessKm, excessAmount: ch.excessAmount });
      log(`  invoice ${inv.invoice.number} = ${brl(inv.invoice.amountCents)} (supersedes ${inv.invoice.supersedes})`);
      must(await send("operator", "BillingEngine", "anchorInvoice", [subId, 1n, inv.hash]), txs, log, "corrected invoice anchored");
    },
  },
  {
    id: "redeem", act: "5 · Reconciliation", title: "FIDC redeems its BRS for reais by Pix", who: "FIDC → Nora", expect: "success",
    explain: "The fund burns BRS; the issuer pays reais to an account in the fund's own name. The issuer's reserve drops by the same amount.",
    async run(_c, log, txs) {
      const bal = await read<bigint>("TestBRS", "balanceOf", [account("fund").address]);
      must(await send("fund", "TestBRS", "redeem", [bal, ("0x" + Buffer.from("PIX-FIDC-ACCOUNT".padEnd(32, "\0")).toString("hex")) as Hex]), txs, log, `FIDC burned ${brl(bal)}`);
      for (const p of await nora.processRedemptions()) log(`  issuer paid ${brl(p.amountCents)} by Pix to ${p.payoutRef}`);
    },
  },
  {
    id: "reconcile", act: "5 · Reconciliation", title: "Full reconciliation: issuer ledger × invoices × chain", who: "reconciliation job", expect: "success",
    explain: "Every Pix is minted exactly once, every invoice matches its anchored hash and charge, splits add up, supply equals reserve.",
    async run(_c, log) {
      const rep = await reconcile({ fix: true });
      for (const f of rep.findings) log(`${f.level === "ok" ? "✔" : f.level === "info" ? "ℹ" : "⚠"} ${f.code}${f.subId ? ` #${f.subId}/p${f.period}` : ""} — ${f.message}`);
      log(`status: ${rep.status.toUpperCase()}`);
    },
  },
  {
    id: "doublePay", act: "Extra · failure paths", title: "Period 2: customer pays the invoice twice", who: "customer → Nora", expect: "success",
    explain: "Overpayment is detected and the excess is refunded to the customer at release.",
    async run(c, log, txs) {
      const subId = BigInt(c.subId);
      must(await attest("telematics", subId, KIND.Odometer, 2n, 12_900n, "telematics-log-2026-12.csv"), txs, log, "period 2 reading 12,900 km");
      const { ch } = await closeAndInvoice(c, 2n, log, txs);
      const o = await nora.createOnRamp(Number(subId), 2, Number(ch.amount));
      for (const k of [1, 2]) {
        const { pix, txs: t } = await nora.simulatePix(o.id, Number(ch.amount), { onStatus: noraStatus(log) });
        txs.push(...t);
        logNoraMint(pix, log);
        log(`  Pix #${k} ${pix.e2eId}: ${pix.status}`);
      }
      await waitWindow(subId, 2n, log);
      must(await send("operator", "SettlementVault", "release", [subId, 2n]), txs, log, "period 2 released");
      const st: any = await read("SettlementVault", "getSettlement", [subId, 2n]);
      log(`  → ${actorByAddress(st.rentRecipient)} ${brl(st.toOwner)}, → LeaseChain ${brl(st.toPlatform)}, refund → customer ${brl(st.refunded)}`);
    },
  },
  {
    id: "tamper", act: "Extra · failure paths", title: "Someone edits the period-1 invoice file after anchoring", who: "(off-chain tampering)", expect: "rejected",
    explain: "The anchored hash exposes the edit: the ledger version is authoritative.",
    async run(c, log) {
      const latest = listInvoices().filter((i) => i.invoice.subId === Number(c.subId) && i.invoice.period === 1).pop();
      if (latest) copyFileSync(join(dataDir(), "invoices", latest.file), join(dataDir(), "invoices", latest.file + ".bak"));
      const f = tamperInvoice(Number(c.subId), 1);
      log(`  ${f} edited: amount +R$ 100.00 "late fee"`);
      const rep = await reconcile();
      for (const x of rep.findings.filter((x) => x.code === "INVOICE_TAMPERED")) log(`✖ reconciliation: ${x.code} — ${x.message}`);
    },
  },
  {
    id: "untamper", act: "Extra · failure paths", title: "Restore the invoice from backup", who: "operator", expect: "success",
    explain: "Restoring the original document makes its hash match the ledger again.",
    async run(_c, log) {
      const dir = join(dataDir(), "invoices");
      for (const i of listInvoices()) {
        const bak = join(dir, i.file + ".bak");
        if (existsSync(bak)) { copyFileSync(bak, join(dir, i.file)); log(`  ${i.file} restored`); }
      }
      const rep = await reconcile();
      log(`reconciliation status: ${rep.status.toUpperCase()}`);
    },
  },
  {
    id: "validatorDown", act: "Extra · resilience", title: "Stop Nora's validator; the network keeps finalizing", who: "network", expect: "success",
    explain: "QBFT with 4 validators tolerates 1 faulty: 3 of 4 still commit blocks with immediate finality.",
    async run(c, log, txs) {
      await run("docker", ["stop", "lc-val-nora"], { timeout: 30_000 });
      log("  lc-val-nora stopped (3 of 4 validators online)");
      must(await attest("workshop", BigInt(c.subId), KIND.Maintenance, 0n, 1n, "workshop-job-card-oil-change.pdf"), txs, log, "maintenance event finalized with 3 validators");
    },
  },
  {
    id: "validatorUp", act: "Extra · resilience", title: "Restart Nora's validator; it re-syncs", who: "network", expect: "success",
    explain: "The node catches up from its peers and rejoins the validator set.",
    async run(_c, log) {
      await run("docker", ["start", "lc-val-nora"], { timeout: 30_000 });
      log("  lc-val-nora started; it will re-sync the missed blocks from its peers");
    },
  },
];

export async function runStep(id: string): Promise<StepResult> {
  const step = STEPS.find((s) => s.id === id);
  if (!step) throw new Error(`unknown step ${id}`);
  const c = loadCtx();
  const lines: string[] = [];
  const txs: TxResult[] = [];
  const log = (s: string) => lines.push(s);
  try {
    await step.run(c, log, txs);
    c.done[id] = { at: new Date().toISOString(), ok: true, lines };
    c.txlog = [...(c.txlog ?? []), ...txs.map((t) => ({ ...t, error: t.error && pretty(t.error), step: id }))];
    saveCtx(c);
    return { ok: true, lines, txs };
  } catch (e: any) {
    lines.push(`ERROR: ${e.message ?? e}`);
    c.done[id] = { at: new Date().toISOString(), ok: false, lines };
    c.txlog = [...(c.txlog ?? []), ...txs.map((t) => ({ ...t, error: t.error && pretty(t.error), step: id }))];
    saveCtx(c);
    return { ok: false, lines, txs };
  }
}

export function resetScenario() {
  saveCtx({ done: {} });
}
