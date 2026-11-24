import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { generateMnemonic, english } from "viem/accounts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ENV_FILE = join(ROOT, ".env");

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(ENV_FILE)) return out;
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^"|"$/g, "");
  }
  return out;
}

const fileEnv = loadEnv();
const env = (k: string, d = ""): string => process.env[k] ?? fileEnv[k] ?? d;

export function ensureMnemonic(): string {
  const current = env("LEASECHAIN_MNEMONIC");
  if (current) return current;
  const m = generateMnemonic(english);
  fileEnv.LEASECHAIN_MNEMONIC = m;
  const prev = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  writeFileSync(ENV_FILE, `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}# lab-only keys, never use for real value\nLEASECHAIN_MNEMONIC="${m}"\n`, { mode: 0o600 });
  return m;
}

export const config = {
  rpcUrl: env("RPC_URL", "http://127.0.0.1:8645"),
  network: env("NETWORK", "besu"),
  port: Number(env("PORT", "4100")),
  host: env("HOST", "127.0.0.1"),
  disputeWindowSeconds: Number(env("DISPUTE_WINDOW_SECONDS", "20")),
  noraMode: env("NORA_MODE", "mock"),
  noraBaseUrl: env("NORA_BASE_URL", ""),
  noraApiKey: env("NORA_API_KEY", ""),
};

export type ActorId =
  | "governor" | "gateway" | "treasury" | "operator" | "customer" | "inspector" | "telematics"
  | "workshop" | "nora" | "fund" | "fundB" | "auditor" | "outsider";

export interface ActorDef {
  id: ActorId;
  index: number;
  name: string;
  org: string;
  roles: string[];
  how: string;
}

export const ACTORS: ActorDef[] = [
  { id: "governor", index: 0, name: "LeaseChain — governance key", org: "LEASECHAIN", roles: ["GOVERNOR"], how: "own transaction" },
  { id: "gateway", index: 1, name: "LeaseChain — API gateway (relayer)", org: "LEASECHAIN", roles: ["RELAYER"], how: "submits transactions, cannot sign for others" },
  { id: "treasury", index: 2, name: "LeaseChain — platform fee wallet", org: "LEASECHAIN", roles: ["PLATFORM"], how: "receives fees" },
  { id: "operator", index: 3, name: "Frota Sul Locações (fictitious operator)", org: "FROTASUL", roles: ["OPERATOR"], how: "own signer instance, own transactions" },
  { id: "customer", index: 4, name: "Logística Litoral Ltda (fictitious customer)", org: "LITORAL", roles: ["SUBSCRIBER"], how: "EIP-712 signature on device, relayed" },
  { id: "inspector", index: 5, name: "Vistoria Independente SC (fictitious inspector)", org: "VISTORIA", roles: ["INSPECTOR"], how: "EIP-712 attestation via API, relayed" },
  { id: "telematics", index: 6, name: "TeleKm Telemetria (fictitious)", org: "TELEKM", roles: ["TELEMATICS"], how: "EIP-712 attestation via API, relayed" },
  { id: "workshop", index: 7, name: "Oficina Parceira (fictitious workshop)", org: "OFICINA", roles: ["WORKSHOP"], how: "EIP-712 attestation via API, relayed" },
  { id: "nora", index: 8, name: "Nora Finance — authorized minter (lab mock)", org: "NORA", roles: ["TOKEN_ISSUER"], how: "mints BRS for each Pix received" },
  { id: "fund", index: 9, name: "FIDC Frota Sul — administrator (fictitious)", org: "FIDC", roles: ["FINANCIER"], how: "own node, own transactions" },
  { id: "fundB", index: 10, name: "Another FIDC (fictitious)", org: "FIDCB", roles: ["FINANCIER"], how: "own transactions" },
  { id: "auditor", index: 11, name: "Auditor (read-only)", org: "AUDIT", roles: ["AUDITOR"], how: "reads blocks" },
  { id: "outsider", index: 12, name: "Unregistered account", org: "", roles: [], how: "not in the role registry" },
];

export const VALIDATOR_ORGS = [
  { container: "lc-val-leasechain", org: "LeaseChain", ip: "172.29.0.11" },
  { container: "lc-val-operator", org: "Fleet operator", ip: "172.29.0.12" },
  { container: "lc-val-fidc", org: "FIDC administrator", ip: "172.29.0.13" },
  { container: "lc-val-nora", org: "Token issuer (Nora)", ip: "172.29.0.14" },
];

export const brl = (cents: bigint | number | string): string =>
  `R$ ${(Number(BigInt(cents)) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
