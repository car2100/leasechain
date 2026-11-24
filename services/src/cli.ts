import { deploy } from "./deploy.ts";
import { STEPS, runStep, resetScenario, loadCtx } from "./scenario.ts";
import { reconcile } from "./reconcile.ts";
import { ensureMnemonic } from "./config.ts";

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
    default:
      console.log("usage: node src/cli.ts deploy [--force] | demo [step...] | steps | reconcile [--fix] | reset");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
