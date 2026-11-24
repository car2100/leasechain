import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient, createWalletClient, http, defineChain, decodeErrorResult, keccak256, toBytes,
  BaseError, ContractFunctionRevertedError,
  type Abi, type Address, type Hex, type PublicClient, type Chain,
} from "viem";
import { mnemonicToAccount, type HDAccount } from "viem/accounts";
import { ROOT, ACTORS, config, ensureMnemonic, type ActorId } from "./config.ts";

export const CONTRACTS = [
  "RoleRegistry", "PlanRegistry", "SubscriptionManager", "AttestationRegistry", "BillingEngine",
  "ReceivablesRegistry", "TestBRS", "SettlementVault", "DisputeManager",
] as const;
export type ContractName = (typeof CONTRACTS)[number];

interface Artifact { abi: Abi; bytecode: Hex }
const artifacts = new Map<string, Artifact>();
export function artifact(name: ContractName): Artifact {
  let a = artifacts.get(name);
  if (!a) {
    const j = JSON.parse(readFileSync(join(ROOT, "contracts", "out", `${name}.sol`, `${name}.json`), "utf8"));
    a = { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
    artifacts.set(name, a);
  }
  return a;
}

export function mergedAbi(): Abi {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const n of CONTRACTS) {
    for (const item of artifact(n).abi as any[]) {
      if (item.type !== "error" && item.type !== "event") continue;
      const key = item.type + item.name + JSON.stringify(item.inputs.map((i: any) => i.type));
      if (!seen.has(key)) { seen.add(key); out.push(item); }
    }
  }
  return out as Abi;
}

export interface Deployment {
  network: string;
  chainId: number;
  rpcUrl: string;
  deployedAtBlock: number;
  deployedAt: string;
  contracts: Record<ContractName, Address>;
  actors: Record<ActorId, Address>;
}

export const deploymentFile = () => join(ROOT, "deployments", `${config.network}.json`);
export function loadDeployment(): Deployment | null {
  const f = deploymentFile();
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Deployment) : null;
}
export function saveDeployment(d: Deployment) {
  mkdirSync(join(ROOT, "deployments"), { recursive: true });
  writeFileSync(deploymentFile(), JSON.stringify(d, null, 2) + "\n");
}

let chain: Chain | null = null;
let pub: PublicClient | null = null;
export async function client(): Promise<PublicClient> {
  if (pub) return pub;
  const probe = createPublicClient({ transport: http(config.rpcUrl) });
  const id = await probe.getChainId();
  chain = defineChain({
    id, name: `LeaseChain ${config.network}`, nativeCurrency: { name: "none", symbol: "NONE", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  pub = createPublicClient({ chain, transport: http(config.rpcUrl), pollingInterval: 500 }) as PublicClient;
  return pub;
}

const accounts = new Map<ActorId, HDAccount>();
export function account(id: ActorId): HDAccount {
  let a = accounts.get(id);
  if (!a) {
    const def = ACTORS.find((x) => x.id === id)!;
    a = mnemonicToAccount(ensureMnemonic(), { addressIndex: def.index });
    accounts.set(id, a);
  }
  return a;
}

export function wallet(id: ActorId) {
  if (!chain) throw new Error("call client() first");
  return createWalletClient({ account: account(id), chain, transport: http(config.rpcUrl) });
}

export const roleId = (name: string): Hex => keccak256(toBytes(name));
export const orgCode = (code: string): Hex => ("0x" + Buffer.from(code.padEnd(32, "\0")).toString("hex").slice(0, 64)) as Hex;

export interface TxResult {
  ok: boolean;
  from: ActorId;
  contract: ContractName;
  fn: string;
  hash?: Hex;
  block?: number;
  error?: string;
  result?: unknown;
}

function fmtArgs(args: readonly unknown[] | undefined): string {
  return (args ?? []).map((a) => (typeof a === "bigint" ? a.toString() : String(a))).join(", ");
}

export function decodeRevert(data: Hex | undefined): string | undefined {
  if (!data || data === "0x") return undefined;
  try {
    const d = decodeErrorResult({ abi: mergedAbi(), data });
    return `${d.errorName}(${fmtArgs(d.args)})`;
  } catch {
    return data;
  }
}

function errorFrom(err: unknown): string {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (r?.data) return `${r.data.errorName}(${fmtArgs(r.data.args)})`;
    if (r?.raw) return decodeRevert(r.raw) ?? r.shortMessage;
    return err.shortMessage;
  }
  return String(err);
}

export async function send(
  from: ActorId, contract: ContractName, fn: string, args: readonly unknown[] = [],
  opts: { recordRejection?: boolean } = {},
): Promise<TxResult> {
  const pc = await client();
  const dep = loadDeployment();
  if (!dep) throw new Error("not deployed");
  const address = dep.contracts[contract];
  const abi = [...artifact(contract).abi, ...mergedAbi()] as Abi;
  const base: TxResult = { ok: false, from, contract, fn };
  let result: unknown;
  let simulatedError: string | undefined;
  try {
    const sim = await pc.simulateContract({ address, abi, functionName: fn as any, args: args as any, account: account(from) });
    result = sim.result;
  } catch (e) {
    simulatedError = errorFrom(e);
    if (!opts.recordRejection) return { ...base, error: simulatedError };
  }
  const hash = await wallet(from).writeContract({
    address, abi, functionName: fn as any, args: args as any, gas: 3_000_000n, gasPrice: 0n, chain: undefined,
  } as any);
  const receipt = await pc.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const block = Number(receipt.blockNumber);
  if (receipt.status === "success") return { ...base, ok: true, hash, block, result };
  const raw = (await pc.request({ method: "eth_getTransactionReceipt" as any, params: [hash] as any })) as any;
  return { ...base, hash, block, error: decodeRevert(raw?.revertReason) ?? simulatedError ?? "reverted" };
}

export async function read<T = any>(contract: ContractName, fn: string, args: readonly unknown[] = []): Promise<T> {
  const pc = await client();
  const dep = loadDeployment()!;
  return (await pc.readContract({ address: dep.contracts[contract], abi: artifact(contract).abi, functionName: fn as any, args: args as any })) as T;
}

export async function signTyped(
  signer: ActorId, contract: ContractName, primaryType: string,
  fields: { name: string; type: string }[], message: Record<string, unknown>,
): Promise<Hex> {
  const pc = await client();
  const dep = loadDeployment()!;
  return account(signer).signTypedData({
    domain: { name: "LeaseChain", version: "1", chainId: await pc.getChainId(), verifyingContract: dep.contracts[contract] },
    types: { [primaryType]: fields },
    primaryType,
    message,
  } as any);
}
