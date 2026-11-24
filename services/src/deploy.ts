import type { Address, Hex } from "viem";
import { ACTORS, config, type ActorId } from "./config.ts";
import {
  client, wallet, account, artifact, saveDeployment, loadDeployment, send, roleId, orgCode,
  type ContractName, type Deployment,
} from "./chain.ts";

async function deployOne(name: ContractName, args: unknown[]): Promise<{ address: Address; block: number }> {
  const pc = await client();
  const { abi, bytecode } = artifact(name);
  const hash = await wallet("governor").deployContract({ abi, bytecode, args, gas: 12_000_000n, gasPrice: 0n } as any);
  const r = await pc.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy ${name} failed (${hash})`);
  console.log(`  ${name.padEnd(20)} ${r.contractAddress}  block ${r.blockNumber}`);
  return { address: r.contractAddress, block: Number(r.blockNumber) };
}

export async function deploy(force = false): Promise<Deployment> {
  const existing = loadDeployment();
  if (existing && !force) {
    console.log(`already deployed (${config.network}); use --force for a new deployment`);
    return existing;
  }
  const pc = await client();
  const chainId = await pc.getChainId();
  console.log(`deploying to ${config.rpcUrl} (chainId ${chainId})`);
  const governor = account("governor").address;

  const reg = await deployOne("RoleRegistry", [governor, orgCode("LEASECHAIN"), "LeaseChain"]);
  const plans = await deployOne("PlanRegistry", [reg.address]);
  const subs = await deployOne("SubscriptionManager", [reg.address, plans.address]);
  const att = await deployOne("AttestationRegistry", [reg.address, subs.address]);
  const billing = await deployOne("BillingEngine", [reg.address, subs.address, att.address]);
  const recv = await deployOne("ReceivablesRegistry", [reg.address, subs.address]);
  const brs = await deployOne("TestBRS", [reg.address]);
  const vault = await deployOne("SettlementVault", [reg.address, brs.address, subs.address, billing.address, recv.address, account("treasury").address]);
  const disputes = await deployOne("DisputeManager", [reg.address, subs.address, att.address, billing.address, vault.address]);

  const actors = Object.fromEntries(ACTORS.map((a) => [a.id, account(a.id).address])) as Record<ActorId, Address>;
  const d: Deployment = {
    network: config.network, chainId, rpcUrl: config.rpcUrl, deployedAtBlock: reg.block, deployedAt: new Date().toISOString(),
    contracts: {
      RoleRegistry: reg.address, PlanRegistry: plans.address, SubscriptionManager: subs.address,
      AttestationRegistry: att.address, BillingEngine: billing.address, ReceivablesRegistry: recv.address,
      TestBRS: brs.address, SettlementVault: vault.address, DisputeManager: disputes.address,
    },
    actors,
  };
  saveDeployment(d);

  const must = async (p: Promise<{ ok: boolean; error?: string }>, what: string) => {
    const r = await p;
    if (!r.ok) throw new Error(`${what}: ${r.error}`);
  };
  await must(send("governor", "SubscriptionManager", "wire", [att.address]), "wire");
  for (const a of ACTORS) {
    if (!a.org || a.id === "governor") continue;
    await must(send("governor", "RoleRegistry", "registerMember", [actors[a.id], orgCode(a.org), a.name, a.roles.map(roleId)]), `register ${a.id}`);
    console.log(`  registered ${a.id.padEnd(10)} ${a.org.padEnd(10)} ${a.roles.join(",")}`);
  }
  const system: Hex[] = [roleId("SYSTEM")];
  await must(send("governor", "RoleRegistry", "registerMember", [vault.address, orgCode("LEASECHAIN"), "SettlementVault", system]), "vault");
  await must(send("governor", "RoleRegistry", "registerMember", [disputes.address, orgCode("LEASECHAIN"), "DisputeManager", system]), "disputes");
  console.log(`deployment saved: deployments/${config.network}.json`);
  return d;
}
