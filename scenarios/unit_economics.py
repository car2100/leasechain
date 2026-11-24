#!/usr/bin/env python3
import json
import sys
from dataclasses import dataclass, asdict, replace

@dataclass(frozen=True)
class Assumptions:
    vehicles: int = 20
    months: int = 24
    fee_per_vehicle: float = 2169.0
    platform_fee: float = 35.0
    origination_rate: float = 0.02
    referral_rate: float = 0.01
    sales_hours: float = 30.0
    sales_hour_cost: float = 90.0
    cost_to_serve: float = 8.0
    pix_in_today: float = 3.00
    payout_today: float = 6.50
    pix_in_lc: float = 1.00
    payout_lc: float = 3.00
    payouts_per_vehicle: float = 4.0
    recon_hours_per_vehicle_month: float = 0.5
    recon_hour_cost: float = 50.0
    recon_cut: float = 0.75
    contested_share: float = 0.40
    contested_charge: float = 1800.0
    writeoff_today: float = 0.35
    writeoff_lc: float = 0.10
    handling_today: float = 200.0
    handling_lc: float = 50.0
    funding_cut_pp: float = 1.0
    consortium_overhead: float = 6.0

def model(a: Assumptions) -> dict:
    vm = a.vehicles * a.months
    invoice = a.vehicles * a.fee_per_vehicle
    revenue = invoice * a.months
    years = a.months / 12

    platform = a.platform_fee * vm
    origination = a.origination_rate * revenue
    cac = a.referral_rate * revenue + a.sales_hours * a.sales_hour_cost
    serve = a.cost_to_serve * vm
    contribution = platform + origination - cac - serve

    payouts = a.vehicles * a.payouts_per_vehicle
    settle_today = a.months * a.pix_in_today + payouts * a.payout_today
    settle_lc = a.months * a.pix_in_lc + payouts * a.payout_lc
    recon_today = vm * a.recon_hours_per_vehicle_month * a.recon_hour_cost
    recon_lc = recon_today * (1 - a.recon_cut)
    contested = a.vehicles * a.contested_share
    disp_today = contested * (a.contested_charge * a.writeoff_today + a.handling_today)
    disp_lc = contested * (a.contested_charge * a.writeoff_lc + a.handling_lc)
    avg_balance = revenue / 2
    funding = avg_balance * a.funding_cut_pp / 100 * years

    savings_ex_funding = (settle_today - settle_lc) + (recon_today - recon_lc) + (disp_today - disp_lc)
    savings = savings_ex_funding + funding
    net = savings - platform
    overhead = a.consortium_overhead * vm
    per_pp = avg_balance / 100 * years
    return {
        "monthly_invoice": invoice,
        "contract_revenue": revenue,
        "leasechain": {"platform_fee": platform, "origination": origination, "acquisition_cost": -cac,
                       "cost_to_serve": -serve, "contribution": contribution},
        "operator": {
            "settlement_fees": {"today": settle_today, "with_leasechain": settle_lc, "saving": settle_today - settle_lc},
            "reconciliation": {"today": recon_today, "with_leasechain": recon_lc, "saving": recon_today - recon_lc},
            "disputes": {"today": disp_today, "with_leasechain": disp_lc, "saving": disp_today - disp_lc},
            "funding": {"average_balance": avg_balance, "cut_pp": a.funding_cut_pp, "saving": funding},
            "total_saving": savings,
            "platform_fee": -platform,
            "net_benefit": net,
            "net_without_funding": savings_ex_funding - platform,
            "return_on_fee": savings / platform if platform else None,
        },
        "break_even_pp": {
            "operator_net_zero": max(0.0, (platform - savings_ex_funding) / per_pp),
            "cover_consortium_overhead": overhead / per_pp,
        },
        "consortium_overhead": overhead,
        "scale_500_vehicles_per_year": {
            "fees_paid": a.platform_fee * 500 * 12,
            "modelled_savings": savings / vm * 500 * 12,
        },
    }

SCENARIOS = [
    ("Pessimistic", "Fund does not price on-chain verification", {"funding_cut_pp": 0.0}),
    ("Break-even", "Smallest funding effect that makes the operator's net ≥ 0", {"funding_cut_pp": None}),
    ("Moderate", "Half of the white-paper funding effect", {"funding_cut_pp": 0.5}),
    ("White-paper base", "Section 15 of the Technical White Paper", {}),
    ("Optimistic", "Funding effect 1.5 p.p. and 85% reconciliation cut", {"funding_cut_pp": 1.5, "recon_cut": 0.85}),
    ("Conservative ops", "Base funding, but only 50% reconciliation cut and 20% write-off", {"recon_cut": 0.5, "writeoff_lc": 0.20}),
]

PARTNERSHIPS = [
    {"partner": "Nora Finance (BRS issuer)", "role": "Mint/redeem BRS via Pix; token-issuer validator",
     "status": "Sandbox requested through Prof. Jean (Nov 2026); no agreement or credentials yet",
     "in_prototype": "TestBRS + local Nora mock (same mint-per-Pix flow)"},
    {"partner": "Fund-financed operator (first customer)", "role": "Pays platform fee; runs a validator",
     "status": "Target profile only (public example: Fever Fleet / Fleeter Auto FIDC) — not contacted",
     "in_prototype": "Fictitious 'Frota Sul Locações'"},
    {"partner": "FIDC administrator", "role": "Buys rents; verifies collateral on its own validator",
     "status": "Assumed; interview with a fund manager is the pilot's first step",
     "in_prototype": "Fictitious 'FIDC Frota Sul'"},
    {"partner": "Inspectors / telematics / workshops", "role": "Sign vehicle events via API",
     "status": "Assumed available; no agreement", "in_prototype": "Fictitious attesters with their own keys"},
    {"partner": "Legal opinion (stablecoin, assignment, e-signature)", "role": "Gate before real money",
     "status": "Not obtained", "in_prototype": "No real value moves; test token only"},
]

def run_all() -> dict:
    base = Assumptions()
    out = []
    for name, desc, over in SCENARIOS:
        if over.get("funding_cut_pp", 0) is None:
            be = model(replace(base, funding_cut_pp=0))["break_even_pp"]["operator_net_zero"]
            over = {"funding_cut_pp": round(be, 4)}
        a = replace(base, **over)
        out.append({"name": name, "description": desc, "overrides": over, "result": model(a)})
    return {"label": "SCENARIOS — assumptions not validated with customers, funds or Nora",
            "assumptions": asdict(base), "scenarios": out, "partnerships": PARTNERSHIPS}

def brl(x: float) -> str:
    x = round(x)
    return ("-" if x < 0 else "") + "R$ {:,.0f}".format(abs(x))

def main() -> None:
    data = run_all()
    if "--json" in sys.argv:
        print(json.dumps(data, indent=2))
        return
    print(data["label"] + "\n")
    base = next(s for s in data["scenarios"] if s["name"] == "White-paper base")["result"]
    op = base["operator"]
    print(f"Operation: 20 vehicles × 24 months, invoice {brl(base['monthly_invoice'])}/month, revenue {brl(base['contract_revenue'])}")
    print(f"LeaseChain contribution: {brl(base['leasechain']['contribution'])}")
    for k in ("settlement_fees", "reconciliation", "disputes"):
        print(f"  {k:<16} today {brl(op[k]['today']):>10}  with LC {brl(op[k]['with_leasechain']):>10}  saving {brl(op[k]['saving']):>9}")
    print(f"  funding          {op['funding']['cut_pp']} p.p./yr on {brl(op['funding']['average_balance'])}        saving {brl(op['funding']['saving']):>9}")
    print(f"  total saving {brl(op['total_saving'])}, fee {brl(op['platform_fee'])}, net {brl(op['net_benefit'])}, net w/o funding {brl(op['net_without_funding'])}")
    be = base["break_even_pp"]
    print(f"Break-even funding cut: {be['operator_net_zero']:.2f} p.p. (operator net = 0); {be['cover_consortium_overhead']:.2f} p.p. (covers consortium overhead {brl(base['consortium_overhead'])})\n")
    print(f"{'Scenario':<18} {'funding p.p.':>12} {'saving':>10} {'net':>10}  description")
    for s in data["scenarios"]:
        r = s["result"]["operator"]
        print(f"{s['name']:<18} {r['funding']['cut_pp']:>12.2f} {brl(r['total_saving']):>10} {brl(r['net_benefit']):>10}  {s['description']}")
    print("\nPartnership assumptions:")
    for p in data["partnerships"]:
        print(f"  - {p['partner']}: {p['status']}")

if __name__ == "__main__":
    main()
