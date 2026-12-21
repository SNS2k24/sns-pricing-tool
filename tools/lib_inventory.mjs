// Shared helpers for the inventory tooling. No network calls here.

// Bulk (quantity-only) parts: MISC, cables, batteries, conduit.
// Everything else is serialised. This is a first guess: the baseline script
// writes a review CSV so the owner can correct it before anything is applied.
const BULK_RULES = [
  ['misc', /\bmisc\b/i],
  ['cable', /\b(cable|cat\s?[5-7]a?|patch lead|ethernet lead)\b/i],
  // Small consumable cells only. Battery packs / battery-powered products
  // (EcoFlow, doorbells) are real products and stay serialised.
  ['battery', /\b(cr123a?|cr2032|aaa?)\b|\bbatter(y|ies)\s+replacement\b/i],
  ['labour', /\blabour\b/i],
  ['conduit', /\b(conduit|trunking)\b/i],
];

// Description text after these words usually mentions a battery or cable the
// product *uses* (e.g. a PIR that takes 1xCR123A), not the product itself.
// So match on the part number and the first few words of the description only.
export function classifyPart(p) {
  const pn = String(p.sns_pn || '');
  const head = String(p.description || '').split(/\s+/).slice(0, 6).join(' ');
  const text = `${pn} ${head}`;
  for (const [reason, re] of BULK_RULES) {
    if (re.test(text)) return { serialised: false, reason };
  }
  return { serialised: true, reason: '' };
}

export function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
