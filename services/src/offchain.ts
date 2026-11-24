import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { stringToHex, hexToString, encodeAbiParameters, type Hex } from "viem";
import { ROOT, config } from "./config.ts";
import { loadDeployment, send, client, artifact, type TxResult } from "./chain.ts";

export function dataDir(): string {
  const d = loadDeployment();
  const dir = join(ROOT, "services", "data", `${config.network}-${d ? d.contracts.RoleRegistry.slice(2, 10) : "none"}`);
  mkdirSync(join(dir, "invoices"), { recursive: true });
  return dir;
}

export type PixStatus = "RECEIVED" | "MINTED" | "MINT_FAILED";
export interface PixPayment {
  e2eId: string;
  onRampId: string;
  subId: number;
  period: number;
  amountCents: number;
  receivedAt: string;
  status: PixStatus;
  attempts: number;
  webhookDeliveries: number;
  mintTx?: Hex;
  lastError?: string;
}
export interface OnRamp { id: string; subId: number; period: number; amountCents: number; brCode: string; createdAt: string }
export interface Payout { payoutRef: string; holder: string; amountCents: number; burnTx: Hex; paidAt: string }
export interface NoraLedger { onRamps: OnRamp[]; pix: PixPayment[]; payouts: Payout[]; reserveCents: number; lastRedemptionBlock: number }

export interface NoraClient {
  createOnRamp(subId: number, period: number, amountCents: number): Promise<OnRamp>;
  simulatePix(onRampId: string, amountCents: number, opts?: { failMint?: boolean; duplicateWebhook?: boolean }): Promise<{ pix: PixPayment; txs: TxResult[] }>;
  retryFailedMints(): Promise<TxResult[]>;
  processRedemptions(): Promise<Payout[]>;
  ledger(): NoraLedger;
}

const ledgerFile = () => join(dataDir(), "nora-ledger.json");
function loadLedger(): NoraLedger {
  return existsSync(ledgerFile())
    ? JSON.parse(readFileSync(ledgerFile(), "utf8"))
    : { onRamps: [], pix: [], payouts: [], reserveCents: 0, lastRedemptionBlock: 0 };
}
const saveLedger = (l: NoraLedger) => writeFileSync(ledgerFile(), JSON.stringify(l, null, 2));

export const pixRef = (e2eId: string): Hex => stringToHex(e2eId, { size: 32 });
export const pixRefToE2e = (ref: Hex): string => hexToString(ref, { size: 32 });

function newE2eId(): string {
  const t = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
  const rnd = randomBytes(8).toString("hex").toUpperCase().slice(0, 11);
  return `E99999999${t}${rnd}`;
}

class MockNora implements NoraClient {
  ledger() { return loadLedger(); }

  async createOnRamp(subId: number, period: number, amountCents: number): Promise<OnRamp> {
    const l = loadLedger();
    const id = `onramp-${subId}-${period}-${l.onRamps.length + 1}`;
    const o: OnRamp = {
      id, subId, period, amountCents, createdAt: new Date().toISOString(),
      brCode: `00020126580014br.gov.bcb.pix0136lab-nora-mock-${id}5204000053039865406${(amountCents / 100).toFixed(2)}5802BR6304LAB0`,
    };
    l.onRamps.push(o);
    saveLedger(l);
    return o;
  }

  async simulatePix(onRampId: string, amountCents: number, opts: { failMint?: boolean; duplicateWebhook?: boolean } = {}) {
    const l = loadLedger();
    const o = l.onRamps.find((x) => x.id === onRampId);
    if (!o) throw new Error(`unknown on-ramp ${onRampId}`);
    const pix: PixPayment = {
      e2eId: newE2eId(), onRampId, subId: o.subId, period: o.period, amountCents,
      receivedAt: new Date().toISOString(), status: "RECEIVED", attempts: 0, webhookDeliveries: 0,
    };
    l.pix.push(pix);
    l.reserveCents += amountCents;
    saveLedger(l);
    const txs: TxResult[] = [];
    txs.push(await this.webhook(pix.e2eId, opts.failMint));
    if (opts.duplicateWebhook) txs.push(await this.webhook(pix.e2eId, false, true));
    return { pix: loadLedger().pix.find((p) => p.e2eId === pix.e2eId)!, txs };
  }

  private async webhook(e2eId: string, failMint = false, forceOnChain = false): Promise<TxResult> {
    const l = loadLedger();
    const p = l.pix.find((x) => x.e2eId === e2eId)!;
    p.webhookDeliveries += 1;
    if (failMint) {
      p.attempts += 1;
      p.status = "MINT_FAILED";
      p.lastError = "minter RPC timeout (simulated failure)";
      saveLedger(l);
      return { ok: false, from: "nora", contract: "TestBRS", fn: "mintForPix", error: p.lastError };
    }
    if (p.status === "MINTED" && !forceOnChain) {
      saveLedger(l);
      return { ok: true, from: "nora", contract: "TestBRS", fn: "mintForPix", error: "duplicate webhook ignored (already minted)" };
    }
    const vault = loadDeployment()!.contracts.SettlementVault;
    const data = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [BigInt(p.subId), BigInt(p.period)]);
    const r = await send("nora", "TestBRS", "mintForPix", [vault, BigInt(p.amountCents), pixRef(p.e2eId), data], { recordRejection: forceOnChain });
    if (!forceOnChain) {
      p.attempts += 1;
      if (r.ok) { p.status = "MINTED"; p.mintTx = r.hash; p.lastError = undefined; }
      else { p.status = "MINT_FAILED"; p.lastError = r.error; }
    }
    saveLedger(l);
    return r;
  }

  async retryFailedMints(): Promise<TxResult[]> {
    const out: TxResult[] = [];
    for (const p of loadLedger().pix.filter((x) => x.status !== "MINTED")) out.push(await this.webhook(p.e2eId));
    return out;
  }

  async processRedemptions(): Promise<Payout[]> {
    const pc = await client();
    const dep = loadDeployment()!;
    const l = loadLedger();
    const to = await pc.getBlockNumber();
    const from = BigInt(Math.max(l.lastRedemptionBlock + 1, dep.deployedAtBlock));
    if (from > to) return [];
    const logs = await pc.getContractEvents({
      address: dep.contracts.TestBRS, abi: artifact("TestBRS").abi, eventName: "RedemptionRequested", fromBlock: from, toBlock: to,
    });
    const paid: Payout[] = [];
    for (const lg of logs as any[]) {
      const payout: Payout = {
        payoutRef: hexToString(lg.args.payoutRef, { size: 32 }).replace(/\0+$/, ""), holder: lg.args.holder,
        amountCents: Number(lg.args.amount), burnTx: lg.transactionHash, paidAt: new Date().toISOString(),
      };
      if (!l.payouts.some((x) => x.burnTx === payout.burnTx)) {
        l.payouts.push(payout);
        l.reserveCents -= payout.amountCents;
        paid.push(payout);
      }
    }
    l.lastRedemptionBlock = Number(to);
    saveLedger(l);
    return paid;
  }
}

class NoraSandbox implements NoraClient {
  private fail(): never {
    throw new Error("Nora sandbox not configured yet (set NORA_BASE_URL / NORA_API_KEY); see docs/NORA.md");
  }
  ledger(): NoraLedger { return loadLedger(); }
  async createOnRamp(): Promise<OnRamp> { return this.fail(); }
  async simulatePix(): Promise<{ pix: PixPayment; txs: TxResult[] }> { return this.fail(); }
  async retryFailedMints(): Promise<TxResult[]> { return this.fail(); }
  async processRedemptions(): Promise<Payout[]> { return this.fail(); }
}

export const nora: NoraClient = config.noraMode === "sandbox" ? new NoraSandbox() : new MockNora();

export interface Invoice {
  number: string;
  issuer: string;
  customer: string;
  subId: number;
  period: number;
  revision: number;
  amountCents: number;
  lines: { description: string; amountCents: number }[];
  ledgerRef: { chainId: number; billingEngine: string; subId: number; period: number; revision: number };
  issuedAt: string;
  supersedes?: string;
}

const invoiceFile = (subId: number, period: number, revision: number) =>
  join(dataDir(), "invoices", `INV-${subId}-${period}-r${revision}.json`);

export const sha256Hex = (bytes: Buffer | string): Hex => ("0x" + createHash("sha256").update(bytes).digest("hex")) as Hex;

export function issueInvoice(c: {
  subId: number; period: number; revision: number; amount: bigint; base: bigint; excessKm: bigint; excessAmount: bigint;
}): { invoice: Invoice; hash: Hex; file: string } {
  const dep = loadDeployment()!;
  const invoice: Invoice = {
    number: `FS-${String(c.subId).padStart(4, "0")}-${String(c.period).padStart(2, "0")}${c.revision ? `-R${c.revision}` : ""}`,
    issuer: "Frota Sul Locações (fictitious) — CNPJ 00.000.000/0001-00",
    customer: "Logística Litoral Ltda (fictitious) — CNPJ 11.111.111/0001-11",
    subId: c.subId, period: c.period, revision: c.revision, amountCents: Number(c.amount),
    lines: [
      { description: "Monthly vehicle subscription fee", amountCents: Number(c.base) },
      ...(c.excessKm > 0n ? [{ description: `Excess mileage: ${c.excessKm} km`, amountCents: Number(c.excessAmount) }] : []),
    ],
    ledgerRef: { chainId: dep.chainId, billingEngine: dep.contracts.BillingEngine, subId: c.subId, period: c.period, revision: c.revision },
    issuedAt: new Date().toISOString(),
    ...(c.revision ? { supersedes: invoiceFile(c.subId, c.period, c.revision - 1).split("/").pop() } : {}),
  };
  const file = invoiceFile(c.subId, c.period, c.revision);
  const bytes = JSON.stringify(invoice, null, 2);
  writeFileSync(file, bytes);
  return { invoice, hash: sha256Hex(bytes), file };
}

export function listInvoices(): { file: string; invoice: Invoice; hash: Hex }[] {
  const dir = join(dataDir(), "invoices");
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const bytes = readFileSync(join(dir, f));
    return { file: f, invoice: JSON.parse(bytes.toString()) as Invoice, hash: sha256Hex(bytes) };
  });
}

export function tamperInvoice(subId: number, period: number): string | null {
  const inv = listInvoices().filter((x) => x.invoice.subId === subId && x.invoice.period === period).pop();
  if (!inv) return null;
  const path = join(dataDir(), "invoices", inv.file);
  const j = JSON.parse(readFileSync(path, "utf8"));
  j.amountCents += 10_000;
  j.lines.push({ description: "Late fee (added after issuance)", amountCents: 10_000 });
  writeFileSync(path, JSON.stringify(j, null, 2));
  return inv.file;
}
