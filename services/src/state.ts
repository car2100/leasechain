import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseEventLogs, formatUnits, type Address, type Hex } from "viem";
import { ACTORS, VALIDATOR_ORGS, config } from "./config.ts";
import { client, loadDeployment, mergedAbi, read, CONTRACTS, type ContractName } from "./chain.ts";

const run = promisify(execFile);

export interface ChainEvent {
  block: number;
  tx: Hex;
  logIndex: number;
  contract: ContractName;
  name: string;
  args: Record<string, string>;
  submittedBy?: string;
  timestamp?: number;
}

const json = (v: unknown): string => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? `[${v.map(json).join(", ")}]` : typeof v === "object" && v !== null ? JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) : String(v));

let cache: { deployment: string; lastBlock: number; events: ChainEvent[] } = { deployment: "", lastBlock: 0, events: [] };
const senders = new Map<Hex, string>();
const blockTimes = new Map<number, number>();

export function actorByAddress(addr?: string): string | undefined {
  const d = loadDeployment();
  if (!d || !addr) return undefined;
  const a = Object.entries(d.actors).find(([, v]) => v.toLowerCase() === addr.toLowerCase());
  if (a) return a[0];
  const c = Object.entries(d.contracts).find(([, v]) => v.toLowerCase() === addr.toLowerCase());
  return c ? c[0] : undefined;
}

let inflight: Promise<ChainEvent[]> | null = null;
export function events(): Promise<ChainEvent[]> {
  inflight ??= syncEvents().finally(() => { inflight = null; });
  return inflight;
}

async function syncEvents(): Promise<ChainEvent[]> {
  const d = loadDeployment();
  if (!d) return [];
  const pc = await client();
  if (cache.deployment !== d.contracts.RoleRegistry) cache = { deployment: d.contracts.RoleRegistry, lastBlock: d.deployedAtBlock - 1, events: [] };
  const latest = Number(await pc.getBlockNumber());
  const byAddr = new Map(Object.entries(d.contracts).map(([n, a]) => [a.toLowerCase(), n as ContractName]));
  for (let from = cache.lastBlock + 1; from <= latest; from += 2000) {
    const to = Math.min(latest, from + 1999);
    const logs = await pc.getLogs({ address: Object.values(d.contracts) as Address[], fromBlock: BigInt(from), toBlock: BigInt(to) });
    const parsed = parseEventLogs({ abi: mergedAbi(), logs, strict: false }) as any[];
    for (const l of parsed) {
      const tx = l.transactionHash as Hex;
      if (!senders.has(tx)) {
        const t = await pc.getTransaction({ hash: tx });
        senders.set(tx, actorByAddress(t.from) ?? t.from);
      }
      const block = Number(l.blockNumber);
      if (!blockTimes.has(block)) blockTimes.set(block, Number((await pc.getBlock({ blockNumber: l.blockNumber })).timestamp));
      cache.events.push({
        block, tx, logIndex: l.logIndex, contract: byAddr.get(l.address.toLowerCase())!, name: l.eventName,
        args: Object.fromEntries(Object.entries(l.args ?? {}).map(([k, v]) => [k, json(v)])),
        submittedBy: senders.get(tx), timestamp: blockTimes.get(block),
      });
    }
    cache.lastBlock = to;
  }
  return cache.events;
}

async function runningContainers(): Promise<Set<string>> {
  try {
    const { stdout } = await run("docker", ["ps", "--format", "{{.Names}}"], { timeout: 4000 });
    return new Set(stdout.split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

export async function network() {
  const pc = await client();
  const latest = await pc.getBlock();
  let validators: string[] = [];
  try {
    validators = (await pc.request({ method: "qbft_getValidatorsByBlockNumber" as any, params: ["latest"] as any })) as string[];
  } catch {}
  const running = await runningContainers();
  const recent: Record<string, number> = {};
  const n = Number(latest.number);
  const blocks = await Promise.all(Array.from({ length: Math.min(20, n) }, (_, i) => pc.getBlock({ blockNumber: BigInt(n - i) })));
  for (const b of blocks) recent[b.miner.toLowerCase()] = (recent[b.miner.toLowerCase()] ?? 0) + 1;
  let peers = 0;
  try { peers = Number(await pc.request({ method: "net_peerCount" as any })); } catch {}
  return {
    rpcUrl: config.rpcUrl,
    chainId: await pc.getChainId(),
    block: n,
    blockTime: Number(latest.timestamp),
    peers,
    validators: validators.map((addr, i) => ({
      address: addr,
      org: VALIDATOR_ORGS[i]?.org ?? `validator ${i + 1}`,
      container: VALIDATOR_ORGS[i]?.container,
      online: VALIDATOR_ORGS[i] ? running.has(VALIDATOR_ORGS[i].container) : true,
      proposedLast20: recent[addr.toLowerCase()] ?? 0,
    })),
  };
}

const big = (v: any): string => (typeof v === "bigint" ? v.toString() : v);
const plain = (o: any): any => JSON.parse(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const SUB_STATE = ["None", "Offered", "Accepted", "Active", "InDispute", "Ended"];
const KIND = ["None", "Delivery", "Odometer", "Maintenance", "Claim", "Return"];
const DISPUTE = ["None", "Open", "Upheld", "Corrected"];
const ASSIGN = ["None", "Proposed", "Acknowledged", "Active", "Cancelled"];

export async function subscriptions() {
  const d = loadDeployment();
  if (!d) return [];
  const count = Number(await read("SubscriptionManager", "subCount"));
  const attCount = Number(await read("AttestationRegistry", "attestationCount"));
  const dCount = Number(await read("DisputeManager", "disputeCount"));
  const aCount = Number(await read("ReceivablesRegistry", "assignmentCount"));
  const atts = await Promise.all(Array.from({ length: attCount }, (_, i) => read("AttestationRegistry", "getAttestation", [BigInt(i + 1)])));
  const disputes = await Promise.all(Array.from({ length: dCount }, (_, i) => read("DisputeManager", "getDispute", [BigInt(i + 1)])));
  const assigns = await Promise.all(Array.from({ length: aCount }, (_, i) => read("ReceivablesRegistry", "getAssignment", [BigInt(i + 1)])));
  const out = [];
  for (let id = 1; id <= count; id++) {
    const s: any = await read("SubscriptionManager", "getSubscription", [BigInt(id)]);
    const last = Number(await read("BillingEngine", "lastClosedPeriod", [BigInt(id)]));
    const periods = [];
    for (let p = 1; p <= last; p++) {
      const c: any = await read("BillingEngine", "chargeOf", [BigInt(id), BigInt(p)]);
      const st: any = await read("SettlementVault", "getSettlement", [BigInt(id), BigInt(p)]);
      const owner = await read<string>("ReceivablesRegistry", "ownerOf", [BigInt(id), BigInt(p)]);
      periods.push({ period: p, charge: plain(c), settlement: plain(st), rentOwner: actorByAddress(owner) ?? owner });
    }
    out.push({
      subId: id,
      operator: actorByAddress(s.operator), customer: actorByAddress(s.customer),
      state: SUB_STATE[Number(s.state)], version: big(s.version), planId: big(s.planId),
      terms: plain(s.terms), termsHash: await read("SubscriptionManager", "termsHashOf", [BigInt(id)]),
      vehicleRef: s.vehicleRef, contractHash: s.contractHash, startOdometer: big(s.startOdometer),
      openDisputes: big(s.openDisputes), periods,
      attestations: atts.map((a: any, i) => ({ id: i + 1, ...plain(a), kind: KIND[Number(a.kind)], issuer: actorByAddress(a.issuer) }))
        .filter((a: any) => Number(a.subId) === id),
      disputes: disputes.map((x: any, i) => ({ id: i + 1, ...plain(x), status: DISPUTE[Number(x.status)], openedBy: actorByAddress(x.openedBy), resolvedBy: actorByAddress(x.resolvedBy) }))
        .filter((x: any) => Number(x.subId) === id),
      assignments: assigns.map((x: any, i) => ({ id: i + 1, ...plain(x), status: ASSIGN[Number(x.status)], fund: actorByAddress(x.fund), operator: actorByAddress(x.operator) }))
        .filter((x: any) => Number(x.subId) === id),
    });
  }
  return out;
}

export async function actorsWithBalances() {
  const d = loadDeployment();
  return Promise.all(ACTORS.map(async (a) => {
    const address = d?.actors[a.id];
    const bal = d && address ? ((await read<bigint>("TestBRS", "balanceOf", [address])) as bigint) : 0n;
    return { ...a, address, brs: formatUnits(bal, 2) };
  }));
}

export async function brsSupply(): Promise<bigint> {
  return (await read<bigint>("TestBRS", "totalSupply")) as bigint;
}

export { CONTRACTS };
