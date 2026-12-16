// Per-line tax fields. Lines carry up to two taxes. The rate is a percent and is stored explicitly in
// taxPercentN / taxRateN. taxAmountN follows the FreshBooks line convention (also a percent) and is only
// read as a fallback for imported data that has no explicit rate.
type Raw = Record<string, unknown>;

function rate(v: unknown): number {
  if (v && typeof v === "object" && "amount" in (v as Raw)) return rate((v as Raw).amount);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Tax percent for tax slot 1 or 2 of a stored line. */
export function lineTaxPercent(l: Raw, slot: 1 | 2): number {
  return rate(l[`taxPercent${slot}`] ?? l[`taxRate${slot}`] ?? l[`taxAmount${slot}`]);
}

/** Both taxes of a stored line, in the shape the create/update APIs accept. Used when copying lines. */
export function copyLineTaxes(l: Raw): Raw {
  const out: Raw = {};
  for (const slot of [1, 2] as const) {
    const name = l[`taxName${slot}`];
    if (!name) continue;
    const pct = lineTaxPercent(l, slot);
    out[`taxName${slot}`] = name;
    out[`taxPercent${slot}`] = pct;
    out[`taxRate${slot}`] = pct;
    out[`taxAmount${slot}`] = String(pct);
    if (l[`taxNumber${slot}`]) out[`taxNumber${slot}`] = l[`taxNumber${slot}`];
  }
  return out;
}

/** Deposit requested on a document: { depositPercent, depositAmount } for PaperDocumentSheet, or {} when none. */
export function documentDeposit(raw: Raw, total: number): { depositPercent?: number; depositAmount?: number } {
  const percent = rate(raw.depositPercent ?? raw.deposit_percent);
  let amount = rate(raw.depositAmount ?? raw.deposit_amount);
  if (amount <= 0 && percent > 0) amount = Math.round(total * percent) / 100;
  return amount > 0 ? { depositPercent: percent || undefined, depositAmount: amount } : {};
}
