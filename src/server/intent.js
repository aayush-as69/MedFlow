// Free-text request routing. No imports on purpose: this file is unit-tested directly with node --test.

// Specific resource words come before the generic "bed/ward" words, and the kind with the most matching words
// wins. Before, "move the infusion pump to ward 3" or "nurse cover for the ICU ward" went to bed assignment
// because "ward" was tested first.
const KEYWORDS = [
  [/discharg/gi, "DISCHARGE_COMPLETION"],
  [/transfer|handoff/gi, "TRANSFER_COORDINATION"],
  [/equipment|ventilator|pump|wheelchair|monitor|infusion/gi, "EQUIPMENT_ALLOCATION"],
  [/staff|shift|roster|coverage|cover\b|nurse/gi, "STAFF_COVERAGE"],
  [/\bbeds?\b|\bwards?\b|admission/gi, "BED_ASSIGNMENT"],
];

export function interpretRequest(kind, text) {
  if (kind) return { kind, method: "explicit", confidence: 1 };
  const scored = KEYWORDS.map(([re, k], order) => ({ kind: k, order, hits: (String(text ?? "").match(re) ?? []).length })).filter((x) => x.hits > 0);
  scored.sort((a, b) => b.hits - a.hits || a.order - b.order);
  if (scored.length) return { kind: scored[0].kind, method: "keyword", confidence: scored.length > 1 && scored[1].hits === scored[0].hits ? 0.55 : 0.7 };
  return { kind: "OPS_REVIEW", method: "default", confidence: 0.5 };
}
