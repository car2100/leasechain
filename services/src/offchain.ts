import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { stringToHex, hexToString, encodeAbiParameters, createPublicClient, createWalletClient, defineChain, http, parseAbi, type Hex, type Address } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { ROOT, config, ensureMnemonic, NORA_CHAINS } from "./config.ts";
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
  source?: "mock" | "nora-sandbox";
  intentId?: string;
  chainId?: string;
  chainMintTx?: Hex;
}
export interface OnRamp {
  id: string; subId: number; period: number; amountCents: number; brCode: string; createdAt: string;
  txid?: string; status?: string; clientReference?: string; statusHistory?: { status: string; at: string }[];
}
export interface Payout { payoutRef: string; holder: string; amountCents: number; burnTx: Hex; paidAt: string }
export interface NoraLedger { onRamps: OnRamp[]; pix: PixPayment[]; payouts: Payout[]; reserveCents: number; lastRedemptionBlock: number }
export interface Backing { chain: string; label: string; wallet: Address; token: Address; cents: bigint; explorer: string }

export interface PayOpts { failMint?: boolean; duplicateWebhook?: boolean; onStatus?: (status: string) => void }

export interface NoraClient {
  readonly mode: "mock" | "sandbox";
  createOnRamp(subId: number, period: number, amountCents: number): Promise<OnRamp>;
  simulatePix(onRampId: string, amountCents: number, opts?: PayOpts): Promise<{ pix: PixPayment; txs: TxResult[] }>;
  retryFailedMints(): Promise<TxResult[]>;
  processRedemptions(): Promise<Payout[]>;
  ledger(): NoraLedger;
  backing(): Promise<Backing | null>;
}

const ledgerFile = () => join(dataDir(), "nora-ledger.json");
function loadLedger(): NoraLedger {
  return existsSync(ledgerFile())
    ? JSON.parse(readFileSync(ledgerFile(), "utf8"))
    : { onRamps: [], pix: [], payouts: [], reserveCents: 0, lastRedemptionBlock: 0 };
}
const saveLedger = (l: NoraLedger) => writeFileSync(ledgerFile(), JSON.stringify(l, null, 2));

export const sha256Hex = (bytes: Buffer | string): Hex => ("0x" + createHash("sha256").update(bytes).digest("hex")) as Hex;

export const pixRef = (pixId: string): Hex =>
  Buffer.byteLength(pixId) <= 32 ? stringToHex(pixId, { size: 32 }) : sha256Hex(pixId);

export const pixRefToE2e = (ref: Hex): string => {
  const s = hexToString(ref, { size: 32 }).replace(/\0+$/, "");
  return /^[\x20-\x7e]+$/.test(s) ? s : ref;
};

function newE2eId(): string {
  const t = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
  const rnd = randomBytes(8).toString("hex").toUpperCase().slice(0, 11);
  return `E99999999${t}${rnd}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

abstract class Issuer implements NoraClient {
  abstract readonly mode: "mock" | "sandbox";
  protected abstract readonly mintFailure: string;
  abstract createOnRamp(subId: number, period: number, amountCents: number): Promise<OnRamp>;
  abstract simulatePix(onRampId: string, amountCents: number, opts?: PayOpts): Promise<{ pix: PixPayment; txs: TxResult[] }>;
  ledger() { return loadLedger(); }
  async backing(): Promise<Backing | null> { return null; }

  protected async deliver(pix: PixPayment, opts: PayOpts) {
    const txs: TxResult[] = [];
    txs.push(await this.credit(pix.e2eId, opts.failMint));
    if (opts.duplicateWebhook) txs.push(await this.credit(pix.e2eId, false, true));
    return { pix: loadLedger().pix.find((p) => p.e2eId === pix.e2eId)!, txs };
  }

  protected async credit(e2eId: string, failMint = false, forceOnChain = false): Promise<TxResult> {
    const l = loadLedger();
    const p = l.pix.find((x) => x.e2eId === e2eId)!;
    p.webhookDeliveries += 1;
    if (failMint) {
      p.attempts += 1;
      p.status = "MINT_FAILED";
      p.lastError = this.mintFailure;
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
    for (const p of loadLedger().pix.filter((x) => x.status !== "MINTED")) out.push(await this.credit(p.e2eId));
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

class MockNora extends Issuer {
  readonly mode = "mock" as const;
  protected readonly mintFailure = "minter RPC timeout (simulated failure)";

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

  async simulatePix(onRampId: string, amountCents: number, opts: PayOpts = {}) {
    const l = loadLedger();
    const o = l.onRamps.find((x) => x.id === onRampId);
    if (!o) throw new Error(`unknown on-ramp ${onRampId}`);
    const pix: PixPayment = {
      e2eId: newE2eId(), onRampId, subId: o.subId, period: o.period, amountCents,
      receivedAt: new Date().toISOString(), status: "RECEIVED", attempts: 0, webhookDeliveries: 0, source: "mock",
    };
    l.pix.push(pix);
    l.reserveCents += amountCents;
    saveLedger(l);
    return this.deliver(pix, opts);
  }
}

export class NoraApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: any;
  constructor(status: number, code: string, message: string, details?: any) {
    super(`Nora API ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const TERMINAL_FAIL = new Set(["expired", "canceled", "failed", "refunding", "refunded"]);
const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export class NoraSandbox extends Issuer {
  readonly mode = "sandbox" as const;
  protected get mintFailure() { return `relay to the LeaseChain network timed out after Nora minted on ${this.chainLabel()} (simulated failure)`; }

  chainLabel() { return NORA_CHAINS[config.noraChain]?.label ?? config.noraChain; }
  wallet(): Address { return (config.noraWallet || mnemonicToAccount(ensureMnemonic(), { addressIndex: config.noraWalletIndex }).address) as Address; }

  async api<T = any>(method: string, path: string, body?: unknown, idempotencyKey?: string, retries = 3): Promise<T> {
    if (!config.noraBaseUrl || !config.noraApiKey) throw new Error("Nora sandbox not configured: set NORA_BASE_URL and NORA_API_KEY in .env");
    const headers: Record<string, string> = { "X-API-Key": config.noraApiKey };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const r = await fetch(config.noraBaseUrl + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    let j: any;
    try { j = text ? JSON.parse(text) : {}; } catch { j = { message: text }; }
    if (r.status === 429 && retries > 0) {
      await sleep(Number(r.headers.get("retry-after") ?? "5") * 1000);
      return this.api(method, path, body, idempotencyKey, retries - 1);
    }
    if (!r.ok) throw new NoraApiError(r.status, j.details?.code ?? j.code ?? "ERROR", j.message ?? text, j.details);
    return j as T;
  }

  async grantWallet(log: (s: string) => void = () => {}): Promise<any> {
    const me = this.wallet().toLowerCase();
    const { wallets } = await this.api("GET", "/v2/wallets");
    const w = wallets.find((x: any) => x.chainId === config.noraChain && x.role !== "whitelister" && x.address.toLowerCase() === me);
    if (!w) throw new Error("settlement wallet not registered: run `node src/cli.ts nora register-wallet` first");
    if (w.state === "active") return w;
    let cd = w.calldata;
    if (!cd || Date.parse(cd.expiresAt) <= Date.now()) {
      const p = await this.api("POST", `/v2/wallets/${w.id}/prepare`, {}, randomUUID());
      cd = p.wallet?.calldata ?? p.calldata;
    }
    if (!cd) throw new Error(`wallet ${w.id} has no grant calldata (state ${w.state})`);
    const account = mnemonicToAccount(ensureMnemonic(), { addressIndex: config.noraWalletIndex });
    if (account.address.toLowerCase() !== String(cd.signerWallet).toLowerCase()) throw new Error(`grant must be signed by ${cd.signerWallet}, settlement wallet is ${account.address}`);
    const chain = defineChain({
      id: Number(String(cd.chainRef).split(":")[1]), name: this.chainLabel(),
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.noraChainRpc] } },
    });
    const pc = createPublicClient({ chain, transport: http(config.noraChainRpc, { timeout: 15_000 }) });
    if ((await pc.getChainId()) !== chain.id) throw new Error(`NORA_CHAIN_RPC is not ${cd.chainRef}`);
    const wc = createWalletClient({ account, chain, transport: http(config.noraChainRpc, { timeout: 15_000 }) });
    const hash = await wc.sendTransaction({ to: cd.to, data: cd.data, value: 0n });
    log(`grant tx ${hash}`);
    await pc.waitForTransactionReceipt({ hash, timeout: 120_000 });
    const key = randomUUID();
    for (let i = 0; ; i++) {
      try {
        return (await this.api("POST", `/v2/wallets/${w.id}/submit`, { txHash: hash }, key)).wallet;
      } catch (e: any) {
        if (!(e instanceof NoraApiError) || e.code !== "RECEIPT_PENDING" || i >= 20) throw e;
        await sleep(3000);
      }
    }
  }

  getIntent(id: string) { return this.api("GET", `/v2/intents/${id}`); }

  private track(l: NoraLedger, intent: any) {
    const o = l.onRamps.find((x) => x.id === intent.id);
    if (!o) return;
    if (o.status !== intent.status) {
      o.status = intent.status;
      o.statusHistory = [...(o.statusHistory ?? []), { status: intent.status, at: new Date().toISOString() }];
    }
  }

  async createOnRamp(subId: number, period: number, amountCents: number): Promise<OnRamp> {
    const dep = loadDeployment()!;
    const l = loadLedger();
    const clientReference = `lc-${dep.contracts.RoleRegistry.slice(2, 10)}-${subId}-${period}-${l.onRamps.length + 1}-${Date.now().toString(36)}`;
    const key = randomUUID();
    const body = { amountCents, destinationWallet: this.wallet(), chainId: config.noraChain, clientReference };
    let intent: any;
    try {
      intent = await this.api("POST", "/v2/intents/onramp", body, key);
    } catch (e: any) {
      if (e instanceof NoraApiError && e.status === 503) intent = await this.api("POST", "/v2/intents/onramp", body, key);
      else throw e;
    }
    const o: OnRamp = {
      id: intent.id, subId, period, amountCents: intent.pixPayment?.amountCents ?? amountCents,
      brCode: intent.pixPayment?.brcode ?? "", txid: intent.pixPayment?.txid, status: intent.status,
      clientReference: intent.clientReference ?? clientReference, createdAt: intent.createdAt ?? new Date().toISOString(),
      statusHistory: [{ status: intent.status, at: new Date().toISOString() }],
    };
    l.onRamps.push(o);
    saveLedger(l);
    return o;
  }

  async waitCompleted(intentId: string, onStatus?: (s: string) => void): Promise<any> {
    const until = Date.now() + config.noraTimeoutSeconds * 1000;
    let last = "";
    for (let delay = 3000; ; delay = Math.min(delay + 2000, 10_000)) {
      const intent = await this.getIntent(intentId);
      const l = loadLedger();
      this.track(l, intent);
      saveLedger(l);
      if (intent.status !== last) { last = intent.status; onStatus?.(last); }
      if (intent.status === "completed") return intent;
      if (TERMINAL_FAIL.has(intent.status)) {
        throw new Error(`Nora intent ${intentId} ended as ${intent.status}${intent.statusReason ? `: ${intent.statusReason}` : ""}${intent.failureCode ? ` (${intent.failureCode})` : ""}`);
      }
      if (Date.now() > until) throw new Error(`Nora intent ${intentId} still ${intent.status} after ${config.noraTimeoutSeconds}s`);
      await sleep(delay);
    }
  }

  async simulatePix(onRampId: string, _amountCents: number, opts: PayOpts = {}) {
    let o = loadLedger().onRamps.find((x) => x.id === onRampId);
    if (!o) throw new Error(`unknown on-ramp ${onRampId}`);
    if (loadLedger().pix.some((p) => p.onRampId === onRampId)) o = await this.createOnRamp(o.subId, o.period, o.amountCents);
    const startBlock = await this.chainBlock();
    const intent = await this.waitCompleted(o.id, opts.onStatus);
    const amount = Number(intent.pixPayment?.amountCents ?? o.amountCents);
    const pix: PixPayment = {
      e2eId: intent.pixPayment?.txid ?? o.txid ?? intent.id, onRampId: o.id, subId: o.subId, period: o.period, amountCents: amount,
      receivedAt: intent.updatedAt ?? new Date().toISOString(), status: "RECEIVED", attempts: 0, webhookDeliveries: 0,
      source: "nora-sandbox", intentId: intent.id, chainId: config.noraChain,
      chainMintTx: intent.metadata?.mintTxSignature ?? await this.findChainMint(amount, startBlock),
    };
    const l = loadLedger();
    l.pix.push(pix);
    l.reserveCents += amount;
    saveLedger(l);
    this.backingCache = undefined;
    return this.deliver(pix, opts);
  }

  private chainClient() {
    return config.noraChainRpc ? createPublicClient({ transport: http(config.noraChainRpc, { timeout: 15_000 }) }) : null;
  }

  private async chainBlock(): Promise<bigint | undefined> {
    try { return await this.chainClient()?.getBlockNumber(); } catch { return undefined; }
  }

  private async findChainMint(amountCents: number, fromBlock?: bigint): Promise<Hex | undefined> {
    const pc = this.chainClient();
    if (!pc) return undefined;
    try {
      const token = config.noraBrs as Address;
      const decimals = await pc.readContract({ address: token, abi: ERC20, functionName: "decimals" });
      const value = BigInt(amountCents) * 10n ** BigInt(decimals - 2);
      const used = new Set(loadLedger().pix.map((p) => p.chainMintTx?.toLowerCase()).filter(Boolean));
      for (let i = 0; i < 6; i++) {
        const head = await pc.getBlockNumber();
        const start = fromBlock && fromBlock > 0n ? fromBlock - 5n : head - 2000n;
        const logs = await pc.getLogs({
          address: token, event: ERC20[2], args: { to: this.wallet() }, fromBlock: start, toBlock: head,
        });
        const hit = logs.find((x) => x.args.value === value && !used.has(x.transactionHash.toLowerCase()));
        if (hit) return hit.transactionHash;
        await sleep(3000);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private backingCache?: { at: number; value: Backing };

  async backing(): Promise<Backing | null> {
    const pc = this.chainClient();
    if (!pc) return null;
    if (this.backingCache && Date.now() - this.backingCache.at < 30_000) return this.backingCache.value;
    const token = config.noraBrs as Address;
    const [bal, decimals] = await Promise.all([
      pc.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [this.wallet()] }),
      pc.readContract({ address: token, abi: ERC20, functionName: "decimals" }),
    ]);
    const value: Backing = {
      chain: config.noraChain, label: this.chainLabel(), wallet: this.wallet(), token,
      cents: bal / 10n ** BigInt(decimals - 2), explorer: NORA_CHAINS[config.noraChain]?.explorer ?? "",
    };
    this.backingCache = { at: Date.now(), value };
    return value;
  }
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
