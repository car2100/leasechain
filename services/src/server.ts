import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, extname } from "node:path";
import { ROOT, ACTORS, config, ensureMnemonic, NORA_CHAINS } from "./config.ts";
import { loadDeployment } from "./chain.ts";
import { network, subscriptions, events, actorsWithBalances, brsSupply } from "./state.ts";
import { reconcile } from "./reconcile.ts";
import { nora, listInvoices } from "./offchain.ts";
import { STEPS, runStep, loadCtx, resetScenario } from "./scenario.ts";
import { deploy } from "./deploy.ts";

const run = promisify(execFile);
const WEB = join(ROOT, "web");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

let queue: Promise<unknown> = Promise.resolve();
let busy: string | null = null;
function exclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const p = queue.then(async () => {
    busy = label;
    try { return await fn(); } finally { busy = null; }
  });
  queue = p.catch(() => undefined);
  return p;
}

let economics: unknown = null;
async function getEconomics() {
  if (!economics) {
    const { stdout } = await run("python3", [join(ROOT, "scenarios", "unit_economics.py"), "--json"]);
    economics = JSON.parse(stdout);
  }
  return economics;
}

async function state() {
  const dep = loadDeployment();
  const net = await network();
  if (!dep) return { deployed: false, network: net, busy };
  const [subs, ev, actors, rec, supply] = await Promise.all([subscriptions(), events(), actorsWithBalances(), reconcile(), brsSupply()]);
  const ctx = loadCtx();
  return {
    deployed: true, busy, network: net, deployment: dep, actors, subscriptions: subs,
    events: ev.slice(-250).reverse(), reconciliation: rec, brsSupply: supply.toString(),
    nora: nora.ledger(), invoices: listInvoices().map((i) => ({ file: i.file, hash: i.hash, ...i.invoice })),
    steps: STEPS.map(({ run: _r, ...s }) => ({ ...s, done: ctx.done?.[s.id] ?? null })),
    txlog: (ctx.txlog ?? []).slice(-60).reverse(),
    config: { disputeWindowSeconds: config.disputeWindowSeconds, noraMode: config.noraMode, noraChain: NORA_CHAINS[config.noraChain] ?? null },
    validatorOrgs: ACTORS.length,
  };
}

const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, replacer));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;
  try {
    if (req.method === "GET" && path === "/api/state") return send(res, 200, await state());
    if (req.method === "GET" && path === "/api/economics") return send(res, 200, await getEconomics());
    if (req.method === "POST" && path.startsWith("/api/steps/")) {
      const id = decodeURIComponent(path.split("/").pop()!);
      return send(res, 200, await exclusive(`step ${id}`, () => runStep(id)));
    }
    if (req.method === "POST" && path === "/api/reconcile") {
      return send(res, 200, await exclusive("reconcile", () => reconcile({ fix: url.searchParams.get("fix") === "1" })));
    }
    if (req.method === "POST" && path === "/api/redeploy") {
      return send(res, 200, await exclusive("new deployment", async () => { const d = await deploy(true); resetScenario(); return d; }));
    }
    if (req.method === "GET") {
      const file = path === "/" ? "index.html" : path.slice(1);
      if (file.includes("..")) return send(res, 400, { error: "bad path" });
      const body = await readFile(join(WEB, file));
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      return res.end(body);
    }
    send(res, 404, { error: "not found" });
  } catch (e: any) {
    if (e?.code === "ENOENT") return send(res, 404, { error: "not found" });
    console.error(e);
    send(res, 500, { error: e?.shortMessage ?? e?.message ?? String(e) });
  }
}

ensureMnemonic();
createServer((req, res) => void handle(req, res)).listen(config.port, config.host, () => {
  console.log(`LeaseChain dashboard: http://${config.host}:${config.port}  (RPC ${config.rpcUrl})`);
});
