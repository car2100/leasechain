import { deploy } from "./deploy.ts";
import { STEPS, runStep, resetScenario, loadCtx } from "./scenario.ts";
import { reconcile } from "./reconcile.ts";
import { randomUUID } from "node:crypto";
import { ensureMnemonic, config, brl } from "./config.ts";
import { NoraSandbox } from "./offchain.ts";

const [cmd, ...rest] = process.argv.slice(2);
const MAIN = STEPS.filter((s) => !s.act.startsWith("Extra")).map((s) => s.id);

async function main() {
  ensureMnemonic();
  switch (cmd) {
    case "deploy":
      await deploy(rest.includes("--force"));
      if (rest.includes("--force")) resetScenario();
      break;
    case "steps":
      for (const s of STEPS) console.log(`${s.id.padEnd(20)} ${s.act.padEnd(40)} ${s.title}`);
      break;
    case "demo": {
      const done = loadCtx().done ?? {};
      const ids = rest.length ? rest : MAIN.filter((id) => !done[id]?.ok);
      for (const id of ids) {
        const s = STEPS.find((x) => x.id === id)!;
        console.log(`\n▶ [${s.act}] ${s.title}  (${s.who})`);
        const r = await runStep(id);
        for (const l of r.lines) console.log(`   ${l}`);
        if (!r.ok) process.exit(1);
      }
      break;
    }
    case "reconcile": {
      const r = await reconcile({ fix: rest.includes("--fix") });
      for (const x of r.repairs) console.log(`repair: ${x}`);
      for (const f of r.findings) console.log(`${f.level.padEnd(5)} ${f.code.padEnd(22)} ${f.subId ? `#${f.subId}/p${f.period} ` : ""}${f.message}${f.action ? `  → ${f.action}` : ""}`);
      console.log(`status: ${r.status}`);
      break;
    }
    case "reset":
      resetScenario();
      break;
    case "nora": {
      const n = new NoraSandbox();
      const show = (label: string, v: unknown) => console.log(`${label.padEnd(18)} ${v}`);
      show("mode", config.noraMode);
      show("API", config.noraBaseUrl || "(NORA_BASE_URL not set)");
      show("chain", `${n.chainLabel()} (${config.noraChain})`);
      show("settlement wallet", n.wallet());
      show("API check", JSON.stringify(await n.api("GET", "/v2/hello")));
      if (rest[0] === "register-wallet") {
        const limitMinor = Number(rest[1] ?? 5_000_000);
        const w = await n.api("POST", "/v2/wallets", { chainId: config.noraChain, address: n.wallet(), limitMinor, label: "leasechain-settlement" }, randomUUID());
        console.log(JSON.stringify(w, null, 2));
      }
      if (rest[0] === "grant") {
        const w = await n.grantWallet((l) => show("grant", l));
        show("grant", `${w.state} (${w.reconciliationStatus})`);
      }
      const { wallets } = await n.api("GET", "/v2/wallets");
      show("wallets", wallets.length ? "" : "none registered");
      for (const w of wallets) console.log(`  ${w.chainId} ${w.address} ${w.role ?? "recipient"} ${w.state} ${w.reconciliationStatus ?? ""}${w.role === "whitelister" ? "" : ` limit ${brl(w.limitMinor ?? w.calldata?.limitMinor ?? 0)}`}`);
      try {
        const b = await n.backing();
        show("BRS balance", b ? `${brl(b.cents)} on ${b.label}` : "(NORA_CHAIN_RPC disabled)");
      } catch (e: any) {
        show("BRS balance", `unavailable: ${e.shortMessage ?? e.message}`);
      }
      const { intents } = await n.api("GET", "/v2/intents?limit=5");
      show("last intents", intents.length ? "" : "none");
      for (const i of intents) console.log(`  ${i.id} ${i.intentType} ${i.status} ${brl(i.pixPayment?.amountCents ?? 0)} ${i.clientReference ?? ""}`);
      break;
    }
    default:
      console.log("usage: node src/cli.ts deploy [--force] | demo [step...] | steps | reconcile [--fix] | reset | nora [register-wallet [limitCents] | grant]");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
