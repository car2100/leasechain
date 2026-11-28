const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const brl = (c) => `R$ ${(Number(c ?? 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const brl0 = (v) => { const r = Math.round(v); return `${r < 0 ? "-" : ""}R$ ${Math.abs(r).toLocaleString("en-US")}`; };
const short = (h, n = 10) => (h ? `${String(h).slice(0, n)}…` : "");
const km = (v) => `${Number(v).toLocaleString("en-US")} km`;
const ZERO = "0x" + "0".repeat(64);
const NAMES = {
  governor: "LeaseChain governance", gateway: "LeaseChain gateway", treasury: "LeaseChain fees", operator: "Frota Sul (operator)",
  customer: "Logística Litoral (customer)", inspector: "Vistoria SC (inspector)", telematics: "TeleKm (telematics)",
  workshop: "Oficina (workshop)", nora: "Nora minter (mock)", fund: "FIDC Frota Sul", fundB: "Another FIDC", auditor: "Auditor", outsider: "Unregistered",
  SettlementVault: "Settlement vault", DisputeManager: "Dispute manager",
};
const who = (id) => NAMES[id] ?? (id ? short(id, 12) : "—");
const KIND = ["None", "Delivery", "Odometer", "Maintenance", "Claim", "Return"];

let S = null;
let ECON = null;
let selected = null;
let running = false;

async function refresh() {
  try {
    const r = await fetch("/api/state");
    S = await r.json();
    if (S.config?.noraMode === "sandbox") {
      NAMES.nora = "Nora bridge (sandbox)";
      $("#banner").textContent = `Test environment — fictitious organizations, Nora sandbox (test BRS on ${S.config.noraChain?.label ?? "testnet"}), no real money or production credentials.`;
    }
    render();
  } catch (e) {
    $("#netchips").innerHTML = `<span class="chip"><span class="dot off"></span>gateway unreachable</span>`;
  }
}

async function runStep(id) {
  if (running) return;
  running = true;
  setBusy(true);
  const step = S.steps.find((s) => s.id === id);
  $("#consoleTitle").textContent = `Output — ${step.title}`;
  $("#console").textContent = "Running… (each transaction waits for a QBFT block, ~2 s)";
  try {
    const r = await (await fetch(`/api/steps/${encodeURIComponent(id)}`, { method: "POST" })).json();
    $("#console").innerHTML = (r.lines ?? [r.error]).map(lineHtml).join("\n");
  } catch (e) {
    $("#console").textContent = String(e);
  }
  running = false;
  setBusy(false);
  await refresh();
}

function lineHtml(l) {
  const cls = l.startsWith("✔") ? "ok-t" : l.startsWith("✖") || l.startsWith("ERROR") ? "err-t" : l.startsWith("⚠") ? "warn-t" : "";
  return `<span class="${cls}">${esc(l)}</span>`;
}

function setBusy(b) {
  document.querySelectorAll("button[data-run], #runNext, #redeploy").forEach((x) => (x.disabled = b));
}

function render() {
  renderChips();
  if (!S.deployed) {
    $("#steps").innerHTML = `<p class="empty">Contracts not deployed. Run <code>npm run deploy</code> or press “New deployment”.</p>`;
    return;
  }
  renderSteps();
  renderContract();
  renderSettlement();
  renderLedger();
  renderNetwork();
  renderScenarios();
}

function renderChips() {
  const n = S.network;
  const online = n.validators.filter((v) => v.online).length;
  $("#netchips").innerHTML = `
    <span class="chip">chainId ${n.chainId}</span>
    <span class="chip">block #${n.block}</span>
    <span class="chip"><span class="dot ${online < n.validators.length ? "off" : ""}"></span>${online}/${n.validators.length} QBFT validators</span>
    ${S.reconciliation ? `<span class="chip">reconciliation <span class="pill ${S.reconciliation.status}">${S.reconciliation.status.toUpperCase()}</span></span>` : ""}
    ${S.busy ? `<span class="chip">⏳ ${esc(S.busy)}</span>` : ""}`;
}

function renderSteps() {
  let html = "";
  let act = "";
  for (const s of S.steps) {
    if (s.act !== act) { act = s.act; html += `<div class="act">${esc(act)}</div>`; }
    const done = s.done;
    const icon = !done ? "○" : done.ok ? (s.expect === "rejected" ? "✖" : "✔") : "!";
    const iconCls = !done ? "" : done.ok ? (s.expect === "rejected" ? "bad" : "ok") : "bad";
    html += `<div class="step ${selected === s.id ? "selected" : ""}" data-step="${s.id}">
      <span class="icon ${iconCls}" title="${done ? (done.ok ? "done" : "failed") : "pending"}">${icon}</span>
      <div><div class="title">${esc(s.title)}</div><div class="who">${esc(s.who)} ${s.expect === "rejected" ? `<span class="tag">expected rejection</span>` : ""}</div></div>
      <button data-run="${s.id}" ${running ? "disabled" : ""}>Run</button>
      <div class="explain">${esc(s.explain)}</div>
    </div>`;
  }
  $("#steps").innerHTML = html;
}

function signoff(label, ev, desc) {
  return `<div class="signoff ${ev ? "done" : ""}">
    <div class="lbl">${esc(label)}</div>
    <div class="val">${ev ? "✔ " + esc(desc(ev)) : "pending"}</div>
    ${ev ? `<div class="meta">block ${ev.block} · ${short(ev.tx, 12)}</div>` : ""}
  </div>`;
}

const findEv = (name, pred = () => true) => S.events.find((e) => e.name === name && pred(e));

function renderContract() {
  const sub = S.subscriptions[0];
  const el = $("#tab-contract");
  if (!sub) { el.innerHTML = `<div class="card"><h3>Contract</h3><p class="empty">No subscription yet — run Act 1.</p></div>`; return; }
  const id = String(sub.subId);
  const offer = findEv("OfferCreated", (e) => e.args.subId === id);
  const acc = findEv("OfferAccepted", (e) => e.args.subId === id);
  const del = S.events.find((e) => e.name === "Attested" && e.args.subId === id && e.args.kind === "1");
  const act = findEv("Activated", (e) => e.args.subId === id);
  const a = sub.assignments[0];
  const aid = a ? String(a.id) : "-";
  const ap = findEv("AssignmentProposed", (e) => e.args.id === aid);
  const ak = findEv("AssignmentAcknowledged", (e) => e.args.id === aid);
  const aa = findEv("AssignmentAccepted", (e) => e.args.id === aid);
  const t = sub.terms;
  const stCls = sub.state === "Active" ? "ok" : sub.state === "InDispute" ? "warn" : "info";
  const amend = S.events.filter((e) => e.name === "Amended" && e.args.subId === id);

  el.innerHTML = `
  <div class="card">
    <h3><span>Subscription #${id} · ${who(sub.operator)} → ${who(sub.customer)}</span><span class="pill ${stCls}">${sub.state.toUpperCase()}</span></h3>
    <div class="sub" style="margin-bottom:10px">Multi-party contract event: three organizations, three keys. The gateway relays signatures it cannot produce.</div>
    <div class="signoffs">
      ${signoff("1 · Operator offers", offer, () => "offer by Frota Sul")}
      ${signoff("2 · Customer signs terms (EIP-712)", acc, (e) => `signed by ${who("customer")}, submitted by ${who(e.submittedBy)}`)}
      ${signoff("3 · Independent delivery inspection", del, (e) => `${who("inspector")}: ${km(e.args.value)}`)}
      ${signoff("4 · Activation", act, () => "ACTIVE")}
    </div>
  </div>
  <div class="grid2">
    <div class="card">
      <h3>Signed terms <span class="sub">version ${sub.version}</span></h3>
      <dl class="kv">
        <dt>Monthly fee</dt><dd>${brl(t.monthlyFee)}</dd>
        <dt>Allowance</dt><dd>${km(t.allowanceKm)} / month</dd>
        <dt>Excess rate</dt><dd>${brl(t.excessRate)} / km</dd>
        <dt>Term</dt><dd>${t.termMonths} months</dd>
        <dt>Dispute window</dt><dd>${t.disputeWindow} s (lab)</dd>
        <dt>LeaseChain fee</dt><dd>${brl(t.platformFee)} / period</dd>
        <dt>Terms hash</dt><dd class="mono">${short(sub.termsHash, 22)}</dd>
        <dt>Vehicle ref</dt><dd class="mono">${short(sub.vehicleRef, 22)} <span class="sub">(salted VIN hash)</span></dd>
        <dt>Contract PDF</dt><dd class="mono">${short(sub.contractHash, 22)} <span class="sub">(hash only)</span></dd>
      </dl>
      ${amend.length ? `<p class="sub" style="margin-top:8px">Amendments: ${amend.map((e) => `v${e.args.newVersion} (block ${e.block})`).join(", ")}</p>` : ""}
    </div>
    <div class="card">
      <h3>Receivables <span class="sub">rents sold to the FIDC</span></h3>
      ${a ? `<div class="signoffs">
        ${signoff("Operator assigns", ap, (e) => `periods ${e.args.fromPeriod}–${e.args.toPeriod}`)}
        ${signoff("Customer acknowledges", ak, (e) => `signed by customer, via ${who(e.submittedBy)}`)}
        ${signoff("Fund accepts", aa, () => "FIDC owns the rents")}
      </div>
      <p class="sub" style="margin-top:10px">Assignment #${a.id}: <b>${a.status}</b> → rent recipient: <b>${a.status === "Active" ? who(a.fund) : who(a.operator)}</b>. A second assignment of the same periods reverts.</p>`
        : `<p class="empty">Not assigned — rents go to the operator.</p>`}
    </div>
  </div>
  <div class="grid2">
    <div class="card">
      <h3>Signed vehicle events <span class="sub">corrections supersede, never erase</span></h3>
      <div class="scroll"><table>
        <tr><th>#</th><th>Kind</th><th>Period</th><th class="num">Value</th><th>Issuer</th><th>Status</th></tr>
        ${sub.attestations.map((x) => `<tr class="${x.supersededBy !== "0" ? "superseded" : ""}">
          <td>${x.id}</td><td>${x.kind}</td><td>${x.period}</td><td class="num">${x.kind === "Delivery" || x.kind === "Odometer" || x.kind === "Return" ? km(x.value) : esc(x.value)}</td>
          <td>${who(x.issuer)}</td>
          <td class="keep">${x.supersededBy !== "0" ? `<span class="pill warn">superseded by #${x.supersededBy}</span>` : x.supersedes !== "0" ? `<span class="pill info">corrects #${x.supersedes}</span>` : `<span class="pill ok">effective</span>`}</td>
        </tr>`).join("") || `<tr><td colspan="6" class="empty">none</td></tr>`}
      </table></div>
    </div>
    <div class="card">
      <h3>Disputes</h3>
      ${sub.disputes.length ? sub.disputes.map((d) => `<dl class="kv">
        <dt>Dispute #${d.id}</dt><dd><span class="pill ${d.status === "Open" ? "warn" : "ok"}">${d.status.toUpperCase()}</span></dd>
        <dt>Opened by</dt><dd>${who(d.openedBy)} (EIP-712), period ${d.period}, reading #${d.attestationId}</dd>
        <dt>Amount held</dt><dd>${brl(d.amount)}</dd>
        <dt>Evidence</dt><dd class="mono">${short(d.evidenceHash, 22)}</dd>
        ${d.status !== "Open" ? `<dt>Resolved by</dt><dd>${who(d.resolvedBy)}</dd><dt>Charge</dt><dd>${brl(d.oldCharge)} → ${brl(d.newCharge)}</dd><dt>Refunded</dt><dd>${brl(d.refunded)}</dd>` : ""}
      </dl>`).join("<hr>") : `<p class="empty">No disputes.</p>`}
    </div>
  </div>`;
}

function splitBar(st, charge) {
  const total = Number(st.paid) || 1;
  const seg = (v, color, label) => (Number(v) > 0 ? `<span style="width:${(Number(v) / total) * 100}%;background:${color}" title="${label} ${brl(v)}"></span>` : "");
  return `<div class="split">${seg(st.toOwner, "var(--fund)", "rent")}${seg(st.toPlatform, "var(--platform)", "fee")}${seg(st.refunded, "var(--refund)", "refund")}${seg(st.held, "var(--held)", "held")}</div>`;
}

function renderSettlement() {
  const el = $("#tab-settlement");
  const rec = S.reconciliation;
  const sub = S.subscriptions[0];
  const periods = sub?.periods ?? [];
  const tot = rec.totals;
  el.innerHTML = `
  <div class="card">
    <h3>Billing and settlement <span class="sub">charge = F + max(0, ΔO − A) × r · amounts in centavos on-chain</span></h3>
    ${periods.length ? `<div class="scroll"><table>
      <tr><th>Period</th><th>Readings</th><th class="num">Charge</th><th>Invoice</th><th class="num">Paid</th><th>Split</th><th>Rent owner</th></tr>
      ${periods.map((p) => {
        const c = p.charge, st = p.settlement;
        return `<tr>
          <td>${p.period}${c.revision !== "0" ? ` <span class="pill info">rev ${c.revision}</span>` : ""}</td>
          <td>${km(c.odoStart)} → ${km(c.odoEnd)}<div class="sub">${c.excessKm} km excess</div></td>
          <td class="num">${brl(c.amount)}<div class="sub">${brl(c.base)} + ${brl(c.excessAmount)}</div></td>
          <td>${c.invoiceHash === ZERO ? `<span class="pill warn">not anchored</span>` : `<span class="mono">${short(c.invoiceHash, 12)}</span>`}</td>
          <td class="num">${brl(st.paid)}</td>
          <td style="min-width:200px">${Number(st.paid) ? splitBar(st, c) : ""}
            <div class="sub">${st.released ? `rent ${brl(st.toOwner)} · fee ${brl(st.toPlatform)}${Number(st.refunded) ? ` · refund ${brl(st.refunded)}` : ""}${Number(st.held) ? ` · held ${brl(st.held)}` : ""}` : Number(st.held) ? `held ${brl(st.held)} · awaiting release` : "awaiting release"}</div></td>
          <td>${who(p.rentOwner)}</td>
        </tr>`;
      }).join("")}
    </table></div>
    <div class="legend"><span><i style="background:var(--fund)"></i>rent to owner</span><span><i style="background:var(--platform)"></i>LeaseChain fee</span><span><i style="background:var(--refund)"></i>refund to customer</span><span><i style="background:var(--held)"></i>held by dispute</span></div>`
      : `<p class="empty">No closed periods yet.</p>`}
  </div>
  <div class="card">
    <h3><span>Settlement reconciliation <span class="sub">issuer Pix ledger × legal invoices × chain</span></span>
      <span><span class="pill ${rec.status}">${rec.status.toUpperCase()}</span> <button id="reconFix">Run reconciliation (auto-repair)</button></span></h3>
    <div class="totals">
      <div class="total"><div class="lbl">${S.config.noraMode === "sandbox" ? "Nora reserve (reais)" : "Issuer reserve (reais)"}</div><div class="val">${brl(tot.reserveCents)}</div></div>
      <div class="total"><div class="lbl">BRS supply on-chain</div><div class="val">${brl(tot.brsSupply)}</div></div>
      <div class="total"><div class="lbl">Pix received, not minted</div><div class="val">${brl(tot.unmintedCents)}</div></div>
      <div class="total"><div class="lbl">Vault balance</div><div class="val">${brl(tot.vault)}</div></div>
      <div class="total"><div class="lbl">Redeemed by Pix</div><div class="val">${brl(tot.payoutsCents)}</div></div>
      ${tot.backingCents != null ? `<div class="total"><div class="lbl">Nora BRS on ${esc(tot.backingLabel)}</div><div class="val">${brl(tot.backingCents)}</div></div>` : ""}
    </div>
    ${rec.findings.map((f) => `<div class="finding"><div><span class="pill ${f.level}">${f.level.toUpperCase()}</span></div>
      <div><b>${esc(f.code)}</b>${f.subId ? ` <span class="sub">#${f.subId} · period ${f.period}</span>` : ""} — ${esc(f.message)}${f.action ? `<div class="action">→ ${esc(f.action)}</div>` : ""}</div></div>`).join("")}
  </div>
  <div class="grid2">
    <div class="card">
      <h3>Issuer ledger <span class="sub">Nora (${esc(S.config.noraMode)})</span></h3>
      <div class="scroll"><table><tr><th>${S.config.noraMode === "sandbox" ? "Pix txid / Nora intent" : "Pix end-to-end id"}</th><th>Period</th><th class="num">Amount</th><th>Status</th></tr>
      ${S.nora.pix.map((p) => `<tr><td class="mono">${esc(p.e2eId)}${p.intentId ? `<div class="sub">intent ${esc(short(p.intentId, 13))}${p.chainMintTx && S.config.noraChain ? ` · <a href="${S.config.noraChain.explorer}/tx/${p.chainMintTx}" target="_blank" rel="noopener">mint on ${esc(S.config.noraChain.label)}</a>` : ""}</div>` : ""}</td><td>${p.period}</td><td class="num">${brl(p.amountCents)}</td>
        <td><span class="pill ${p.status === "MINTED" ? "ok" : "warn"}">${p.status}</span>${p.attempts > 1 ? ` <span class="sub">${p.attempts} attempts</span>` : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="empty">no Pix yet</td></tr>`}
      </table></div>
    </div>
    <div class="card">
      <h3>Legal invoices <span class="sub">operator ERP (off-chain, authoritative debt)</span></h3>
      <div class="scroll"><table><tr><th>Number</th><th class="num">Amount</th><th>SHA-256</th></tr>
      ${S.invoices.map((i) => `<tr><td>${esc(i.number)}${i.supersedes ? `<div class="sub">supersedes ${esc(i.supersedes)}</div>` : ""}</td><td class="num">${brl(i.amountCents)}</td><td class="mono">${short(i.hash, 14)}</td></tr>`).join("") || `<tr><td colspan="3" class="empty">none</td></tr>`}
      </table></div>
    </div>
  </div>`;
  $("#reconFix").onclick = async () => {
    $("#reconFix").disabled = true;
    const r = await (await fetch("/api/reconcile?fix=1", { method: "POST" })).json();
    $("#consoleTitle").textContent = "Output — reconciliation";
    $("#console").innerHTML = [...(r.repairs ?? []).map((x) => `repair: ${x}`), ...r.findings.map((f) => `${f.level === "ok" ? "✔" : f.level === "info" ? "ℹ" : "⚠"} ${f.code} — ${f.message}`)].map(lineHtml).join("\n");
    await refresh();
  };
}

function renderLedger() {
  const el = $("#tab-ledger");
  el.innerHTML = `
  <div class="card">
    <h3>Transactions decided by the network <span class="sub">rejected attempts are mined too: every validator executed and refused them</span></h3>
    <div class="scroll"><table><tr><th>Block</th><th>Result</th><th>Submitted by</th><th>Call</th><th>Tx</th></tr>
    ${S.txlog.filter((t) => t.hash || !t.ok).map((t) => `<tr><td>${t.block ?? "—"}</td>
      <td>${t.ok ? `<span class="pill ok">ACCEPTED</span>` : `<span class="pill error">REJECTED</span> <span class="mono">${esc(t.error)}</span>`}</td>
      <td>${who(t.from)}</td><td class="mono">${esc(t.contract)}.${esc(t.fn)}</td><td class="mono">${short(t.hash, 14)}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">none yet</td></tr>`}
    </table></div>
  </div>
  <div class="card">
    <h3>Event log <span class="sub">indexed from ${S.network.validators.length} validators' shared chain; rebuildable at any time</span></h3>
    <div class="scroll"><table><tr><th>Block</th><th>Event</th><th>Submitted by</th><th>Key fields</th></tr>
    ${S.events.filter((e) => !["RoleGranted", "MemberRegistered"].includes(e.name)).slice(0, 120).map((e) => `<tr><td>${e.block}</td><td><b>${esc(e.contract)}</b>.${esc(e.name)}</td><td>${who(e.submittedBy)}</td>
      <td class="mono">${esc(Object.entries(e.args).filter(([k]) => !/hash|Hash|ref|Ref|terms/.test(k) || k === "pixRef").slice(0, 5).map(([k, v]) => `${k}=${String(v).length > 20 ? short(v, 12) : v}`).join(" "))}</td></tr>`).join("")}
    </table></div>
  </div>`;
}

function renderNetwork() {
  const el = $("#tab-network");
  const n = S.network;
  el.innerHTML = `
  <div class="card">
    <h3>QBFT validators <span class="sub">n = 4 tolerates f = 1 faulty · zero gas · node allowlist</span></h3>
    <div class="validators">${n.validators.map((v) => `<div class="validator">
      <div class="org"><span class="dot ${v.online ? "" : "off"}"></span> ${esc(v.org)}</div>
      <div class="mono sub">${short(v.address, 16)}</div>
      <div class="sub">${v.online ? "online" : "OFFLINE"} · proposed ${v.proposedLast20}/20 recent blocks</div>
      <div class="bar"><span style="width:${(v.proposedLast20 / 20) * 100}%"></span></div>
    </div>`).join("")}</div>
    <p class="sub" style="margin-top:10px">RPC ${esc(n.rpcUrl)} · chainId ${n.chainId} · ${n.peers} peers · block #${n.block}. Production: one validator per organization (LeaseChain, operator, FIDC administrator, token issuer).</p>
  </div>
  <div class="card">
    <h3>Organizations, roles and test-BRS balances</h3>
    <div class="scroll"><table><tr><th>Organization</th><th>Role</th><th>How it reaches the ledger</th><th>Address</th><th class="num">tBRS</th></tr>
    ${S.actors.map((a) => `<tr><td>${esc(a.name)}</td><td>${a.roles.join(", ") || "<span class='sub'>none</span>"}</td><td class="sub">${esc(a.how)}</td><td class="mono">${short(a.address, 12)}</td><td class="num">${Number(a.brs).toLocaleString("en-US", { minimumFractionDigits: 2 })}</td></tr>`).join("")}
    </table></div>
  </div>
  <div class="card">
    <h3>Deployed contracts</h3>
    <dl class="kv">${Object.entries(S.deployment.contracts).map(([k, v]) => `<dt>${k}</dt><dd class="mono">${v}</dd>`).join("")}</dl>
  </div>`;
}

async function renderScenarios() {
  const el = $("#tab-scenarios");
  if (!ECON) {
    try { ECON = await (await fetch("/api/economics")).json(); } catch { el.innerHTML = `<div class="card"><p class="empty">python3 not available</p></div>`; return; }
  }
  const base = ECON.scenarios.find((s) => s.name === "White-paper base").result;
  const op = base.operator;
  el.innerHTML = `
  <div class="scenario-note"><b>Scenarios, not results.</b> ${esc(ECON.label)}. Source: <code>scenarios/unit_economics.py</code> (reproduces Section 15 of the Technical White Paper).</div>
  <div class="grid2">
    <div class="card">
      <h3>One operation: 20 pickups × 24 months</h3>
      <table>
        <tr><th>Operator cost (24 m)</th><th class="num">Today</th><th class="num">With LeaseChain</th><th class="num">Saving</th></tr>
        <tr><td>Settlement fees</td><td class="num">${brl0(op.settlement_fees.today)}</td><td class="num">${brl0(op.settlement_fees.with_leasechain)}</td><td class="num">${brl0(op.settlement_fees.saving)}</td></tr>
        <tr><td>Reconciliation work</td><td class="num">${brl0(op.reconciliation.today)}</td><td class="num">${brl0(op.reconciliation.with_leasechain)}</td><td class="num">${brl0(op.reconciliation.saving)}</td></tr>
        <tr><td>Disputes at return</td><td class="num">${brl0(op.disputes.today)}</td><td class="num">${brl0(op.disputes.with_leasechain)}</td><td class="num">${brl0(op.disputes.saving)}</td></tr>
        <tr><td>Funding (FIDC −${op.funding.cut_pp} p.p./yr)</td><td class="num">—</td><td class="num">—</td><td class="num">${brl0(op.funding.saving)}</td></tr>
        <tr><td><b>Total saving</b></td><td></td><td></td><td class="num"><b>${brl0(op.total_saving)}</b></td></tr>
        <tr><td>LeaseChain fee</td><td></td><td></td><td class="num">${brl0(op.platform_fee)}</td></tr>
        <tr><td><b>Net to operator</b></td><td></td><td></td><td class="num"><b>${brl0(op.net_benefit)}</b></td></tr>
        <tr><td>Net without the funding effect</td><td></td><td></td><td class="num err-t">${brl0(op.net_without_funding)}</td></tr>
      </table>
      <p class="sub">Break-even funding cut: <b>${base.break_even_pp.operator_net_zero.toFixed(2)} p.p.</b> for the operator's net to reach zero; <b>${base.break_even_pp.cover_consortium_overhead.toFixed(2)} p.p.</b> to cover the consortium overhead (${brl0(base.consortium_overhead)}).</p>
    </div>
    <div class="card">
      <h3>Sensitivity to the key uncertainty</h3>
      <table><tr><th>Scenario</th><th class="num">Funding cut</th><th class="num">Saving</th><th class="num">Net</th></tr>
      ${ECON.scenarios.map((s) => { const r = s.result.operator; return `<tr><td>${esc(s.name)}<div class="sub">${esc(s.description)}</div></td><td class="num">${r.funding.cut_pp.toFixed(2)} p.p.</td><td class="num">${brl0(r.total_saving)}</td><td class="num ${Math.round(r.net_benefit) < 0 ? "err-t" : ""}">${brl0(r.net_benefit)}</td></tr>`; }).join("")}
      </table>
    </div>
  </div>
  <div class="card">
    <h3>Partnership assumptions <span class="sub">none is contracted</span></h3>
    <table><tr><th>Partner</th><th>Role</th><th>Status</th><th>In this prototype</th></tr>
    ${ECON.partnerships.map((p) => `<tr><td><b>${esc(p.partner)}</b></td><td>${esc(p.role)}</td><td>${esc(p.status)}</td><td class="sub">${esc(p.in_prototype)}</td></tr>`).join("")}
    </table>
  </div>`;
}

document.addEventListener("click", (e) => {
  const run = e.target.closest("[data-run]");
  if (run) { selected = run.dataset.run; runStep(run.dataset.run); return; }
  const st = e.target.closest("[data-step]");
  if (st) { selected = selected === st.dataset.step ? null : st.dataset.step; renderSteps(); return; }
  const tab = e.target.closest("[data-tab]");
  if (tab) {
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b === tab));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === `tab-${tab.dataset.tab}`));
  }
});
$("#runNext").onclick = () => {
  const next = S?.steps.find((s) => !s.done?.ok && !s.act.startsWith("Extra"));
  if (next) { selected = next.id; runStep(next.id); }
};
$("#redeploy").onclick = async () => {
  if (running) return;
  running = true; setBusy(true);
  $("#console").textContent = "Deploying a fresh contract suite (~30 s)…";
  const r = await (await fetch("/api/redeploy", { method: "POST" })).json();
  $("#console").textContent = r.error ? `ERROR: ${r.error}` : `New deployment at block ${r.deployedAtBlock}. Story restarted.`;
  running = false; setBusy(false);
  await refresh();
};

refresh();
setInterval(() => { if (!running) refresh(); }, 3000);
