import type { Hex } from "viem";
import { brl } from "./config.ts";
import { loadDeployment, read } from "./chain.ts";
import { events, subscriptions, brsSupply } from "./state.ts";
import { nora, listInvoices, pixRef, pixRefToE2e, type Backing } from "./offchain.ts";

export type Level = "ok" | "info" | "warn" | "error";
export interface Finding { level: Level; code: string; subId?: number; period?: number; message: string; action?: string }

const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000";

export async function reconcile(opts: { fix?: boolean } = {}) {
  const repairs: string[] = [];
  if (opts.fix) {
    for (const r of await nora.retryFailedMints()) repairs.push(r.ok ? `mint retried: ${r.hash}` : `mint retry still failing: ${r.error}`);
    for (const p of await nora.processRedemptions()) repairs.push(`redemption paid by Pix: ${brl(p.amountCents)} to ${p.payoutRef}`);
  }

  const dep = loadDeployment()!;
  const findings: Finding[] = [];
  const ev = await events();
  const subs = await subscriptions();
  const ledger = nora.ledger();
  const invoices = listInvoices();
  const now = Math.floor(Date.now() / 1000);
  const periods: any[] = [];

  for (const s of subs) {
    for (const p of s.periods) {
      const subId = s.subId, period = p.period;
      const c = p.charge, st = p.settlement;
      const row: any = { subId, period, charge: c.amount, revision: c.revision, paid: st.paid, held: st.held, released: st.released };
      const f = (level: Level, code: string, message: string, action?: string) => {
        findings.push({ level, code, subId, period, message, action });
        return code;
      };

      const mine = invoices.filter((i) => i.invoice.subId === subId && i.invoice.period === period);
      const sameRev = mine.filter((i) => i.invoice.revision === Number(c.revision));
      if (c.invoiceHash === ZERO) {
        row.invoice = Number(c.revision) > 0
          ? f("warn", "INVOICE_STALE", `charge recomputed to ${brl(c.amount)} (revision ${c.revision}); the legal invoice was not re-issued`, "operator issues a corrected invoice and anchors its hash")
          : f("warn", "INVOICE_NOT_ANCHORED", `charge ${brl(c.amount)} closed but no legal invoice hash on the ledger`, "operator issues and anchors the invoice; release is blocked until then");
      } else {
        const match = mine.find((i) => i.hash === c.invoiceHash);
        if (!match) {
          row.invoice = sameRev.length
            ? f("error", "INVOICE_TAMPERED", `invoice file ${sameRev[0].file} does not match the anchored hash ${String(c.invoiceHash).slice(0, 12)}…`, "treat the anchored version as authoritative; investigate who edited the file")
            : f("error", "INVOICE_MISSING", "anchored invoice hash has no matching document in the operator's records", "recover the document from backup");
        } else if (BigInt(match.invoice.amountCents) !== BigInt(c.amount)) {
          row.invoice = f("error", "INVOICE_AMOUNT_MISMATCH", `invoice ${brl(match.invoice.amountCents)} vs on-chain charge ${brl(c.amount)}`, "re-issue invoice");
        } else {
          row.invoice = f("ok", "INVOICE_OK", `invoice ${match.invoice.number} = ${brl(c.amount)}, hash anchored`);
        }
      }

      const pix = ledger.pix.filter((x) => x.subId === subId && x.period === period);
      const credits = ev.filter((e) => e.name === "PaymentCredited" && e.args.subId === String(subId) && e.args.period === String(period));
      for (const x of pix.filter((x) => x.status !== "MINTED")) {
        f("warn", "PIX_NOT_MINTED", `Pix ${x.e2eId} (${brl(x.amountCents)}) received by the issuer but not credited on-chain: ${x.lastError ?? "pending"}`, "retry mint — safe, the Pix id can only be minted once");
      }
      for (const cr of credits) {
        const e2e = pixRefToE2e(cr.args.pixRef as Hex);
        const rec = pix.find((x) => pixRef(x.e2eId).toLowerCase() === String(cr.args.pixRef).toLowerCase());
        if (!rec) f("error", "ORPHAN_CREDIT", `on-chain credit ${brl(cr.args.amount)} with Pix id ${e2e} unknown to the issuer`, "freeze: unbacked BRS; escalate to issuer");
        else if (BigInt(rec.amountCents) !== BigInt(cr.args.amount)) f("error", "CREDIT_AMOUNT_MISMATCH", `Pix ${e2e}: issuer ${brl(rec.amountCents)} vs on-chain ${brl(cr.args.amount)}`, "escalate to issuer");
      }
      const creditedSum = credits.reduce((a, e) => a + BigInt(e.args.amount), 0n);
      if (creditedSum !== BigInt(st.paid)) f("error", "VAULT_PAID_MISMATCH", `vault paid ${brl(st.paid)} vs credited events ${brl(creditedSum)}`);

      const paid = BigInt(st.paid), amount = BigInt(c.amount);
      if (paid === 0n) row.payment = f("info", "UNPAID", `awaiting payment of ${brl(amount)}`);
      else if (paid < amount) row.payment = f("warn", "UNDERPAID", `paid ${brl(paid)} of ${brl(amount)}`, "release blocked; customer pays the difference");
      else if (paid > amount && !st.released) row.payment = f("info", "OVERPAID", `paid ${brl(paid)} for ${brl(amount)}; excess ${brl(paid - amount)} is refunded at release`);
      else row.payment = f("ok", "PAID", `paid ${brl(paid)} by ${credits.length} Pix credit(s)`);

      if (st.released) {
        const out = BigInt(st.toOwner) + BigInt(st.toPlatform) + BigInt(st.refunded) + BigInt(st.held);
        if (out !== paid) f("error", "SPLIT_MISMATCH", `paid ${brl(paid)} ≠ owner ${brl(st.toOwner)} + platform ${brl(st.toPlatform)} + refunds ${brl(st.refunded)} + held ${brl(st.held)}`);
        else if (BigInt(st.held) > 0n) row.settlement = f("warn", "HELD", `${brl(st.held)} held by an open dispute; rest released`, "inspector/mediator resolves the dispute");
        else row.settlement = f("ok", "SETTLED", `rent ${brl(st.toOwner)} → ${p.rentOwner}, fee ${brl(st.toPlatform)} → LeaseChain${BigInt(st.refunded) ? `, refund ${brl(st.refunded)} → customer` : ""}`);
      } else if (paid >= amount && paid > 0n) {
        const until = Number(st.lastPaidAt) + Number(s.terms.disputeWindow);
        row.settlement = now < until
          ? f("info", "DISPUTE_WINDOW", `release possible in ${until - now}s`)
          : f("info", "READY_TO_RELEASE", "payment complete and dispute window closed");
      }
      for (const d of s.disputes.filter((x: any) => Number(x.period) === period && BigInt(x.creditDue ?? 0) > 0n)) {
        f("warn", "CREDIT_DUE", `correction found ${brl(d.creditDue)} more overcharge than the amount held, already paid out`, "operator issues a credit note / deducts it from the next invoice");
      }
      periods.push(row);
    }
  }

  const supply = await brsSupply();
  const unminted = ledger.pix.filter((x) => x.status !== "MINTED").reduce((a, x) => a + x.amountCents, 0);
  const expectedReserve = Number(supply) + unminted;
  const received = ledger.pix.reduce((a, x) => a + x.amountCents, 0);
  if (ledger.reserveCents === expectedReserve) {
    findings.push({ level: "ok", code: "RESERVE_OK", message: nora.mode === "sandbox"
      ? `Pix received through Nora ${brl(received)} − redemptions paid ${brl(received - ledger.reserveCents)} = ${brl(ledger.reserveCents)} = credited on-chain ${brl(supply)} + not yet credited ${brl(unminted)}`
      : `issuer reserve ${brl(ledger.reserveCents)} = BRS supply ${brl(supply)} + Pix not yet minted ${brl(unminted)}` });
  } else {
    findings.push({ level: "error", code: "RESERVE_MISMATCH", message: `issuer reserve ${brl(ledger.reserveCents)} ≠ supply ${brl(supply)} + unminted ${brl(unminted)}`, action: "halt minting; issuer investigates" });
  }
  const vaultBal = (await read<bigint>("TestBRS", "balanceOf", [dep.contracts.SettlementVault])) as bigint;
  const expectedVault = subs.flatMap((s) => s.periods).reduce((a, p) => {
    const st = p.settlement;
    return a + BigInt(st.paid) - BigInt(st.toOwner) - BigInt(st.toPlatform) - BigInt(st.refunded);
  }, 0n);
  findings.push(vaultBal === expectedVault
    ? { level: "ok", code: "VAULT_OK", message: `vault holds ${brl(vaultBal)} = Σ paid − released − refunded` }
    : { level: "error", code: "VAULT_MISMATCH", message: `vault ${brl(vaultBal)} vs expected ${brl(expectedVault)}` });
  let backing: Backing | null = null;
  if (nora.mode === "sandbox") {
    try {
      backing = await nora.backing();
    } catch (e: any) {
      findings.push({ level: "info", code: "BACKING_UNKNOWN", message: `could not read the sandbox BRS balance: ${e.shortMessage ?? e.message}` });
    }
    if (backing) {
      findings.push(backing.cents >= supply
        ? { level: "ok", code: "BACKING_OK", message: `${brl(backing.cents)} of Nora sandbox BRS on ${backing.label} (wallet ${backing.wallet.slice(0, 10)}…) backs the ${brl(supply)} credited on the LeaseChain network` }
        : { level: "error", code: "BACKING_SHORT", message: `only ${brl(backing.cents)} of Nora sandbox BRS on ${backing.label} for ${brl(supply)} credited on the LeaseChain network`, action: "halt the relay; compare Nora intents with the wallet's transfers" });
    }
  }
  const redemptions = ev.filter((e) => e.name === "RedemptionRequested");
  const pending = redemptions.filter((r) => !ledger.payouts.some((p) => p.burnTx === r.tx));
  if (pending.length) findings.push({ level: "warn", code: "PAYOUT_PENDING", message: `${pending.length} redemption(s) burned on-chain awaiting Pix payout`, action: "issuer pays out (auto-fix)" });

  const worst: Level = findings.some((f) => f.level === "error") ? "error" : findings.some((f) => f.level === "warn") ? "warn" : "ok";
  return {
    generatedAt: new Date().toISOString(),
    status: worst,
    repairs,
    findings,
    periods,
    totals: {
      brsSupply: supply.toString(),
      reserveCents: ledger.reserveCents,
      pixReceivedCents: ledger.pix.reduce((a, x) => a + x.amountCents, 0),
      unmintedCents: unminted,
      payoutsCents: ledger.payouts.reduce((a, x) => a + x.amountCents, 0),
      vault: vaultBal.toString(),
      backingCents: backing ? backing.cents.toString() : null,
      backingLabel: backing?.label ?? null,
    },
  };
}
