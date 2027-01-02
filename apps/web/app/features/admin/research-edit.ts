import type { Bibliography } from "@aihot/contracts/research";
import { RESEARCH_CLAIMS } from "@aihot/contracts/research";

export interface ResearchDraft {
  metadata: Bibliography;
  structure: string;
  material: { kind: "fulltext" | "abstract-supplement" | "publisher-summary"; text: string; sources: string } | null;
}

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function pair(value: unknown, key: "value" | "text") {
  const filled = (v: unknown) => typeof v === "string" && v.trim() !== "";
  return exactKeys(value, [key, "quote"]) && filled(value[key]) && filled(value.quote);
}

function parseStructure(text: string) {
  const value: unknown = JSON.parse(text);
  const lists = ["areas", "foci", "evidenceStages"];
  const labels = ["documentType", "origin", "clinicalPhase"];
  if (!exactKeys(value, [...lists, ...labels, "claims"])
    || !lists.every(k => Array.isArray(value[k]) && value[k].every(v => pair(v,"value")))
    || !labels.every(k => value[k] === null || pair(value[k],"value"))
    || !exactKeys(value.claims, RESEARCH_CLAIMS.map(c => c.key))
    || !Object.values(value.claims).every(v => v === null || pair(v,"text"))) throw new Error("Invalid structure");
  return value;
}

// Object key order has no editorial meaning. Preserve the order of authors and links.
function canonical(value: unknown) {
  return JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
}

// The API treats an included research object as an intentional manual override,
// even if it is identical to the automatic extraction. Preserve absent groups.
export function researchChanges(initial: ResearchDraft, draft: ResearchDraft) {
  const fields: {researchBibliography?: Bibliography; research?: object; researchMaterial?: object | null} = {};
  const changed = (a: unknown, b: unknown) => canonical(a) !== canonical(b);
  // Trimming on each keystroke drops the space before an initial and the
  // newline before the next author. Clean only edited lines at submission.
  const metadata = changed(initial.metadata.authors, draft.metadata.authors)
    ? { ...draft.metadata, authors: draft.metadata.authors.map(line => line.trim()).filter(Boolean) }
    : draft.metadata;
  if (changed(initial.metadata, metadata)) fields.researchBibliography = metadata;
  const previous = initial.material, next = draft.material;
  const evidenceChanged = previous?.kind !== next?.kind || previous?.text !== next?.text;
  if (evidenceChanged || previous?.sources !== next?.sources) {
    const sources: unknown = next ? JSON.parse(next.sources) : null;
    if (evidenceChanged || changed(previous && JSON.parse(previous.sources), sources)) {
      fields.researchMaterial = next ? { ...next, sources } : null;
    }
  }
  // Recheck the editor's quotations when the evidence itself changes, including removal.
  if (evidenceChanged || initial.structure !== draft.structure) {
    const research = parseStructure(draft.structure);
    if (evidenceChanged || changed(parseStructure(initial.structure), research)) fields.research = research;
  }
  return fields;
}

export class SummaryReviewError extends Error {}

// Match the API's UTF-16 limits. Only the public summary is trimmed before sending.
export const SUMMARY_LIMIT = 2_000;
// Compare raw input so an unfinished source list is protected, too.
export function hasMaterialEdits(original: ResearchDraft["material"], current: NonNullable<ResearchDraft["material"]>) {
  return current.kind !== (original?.kind ?? "abstract-supplement")
    || current.text !== (original?.text ?? "")
    || current.sources !== (original?.sources ?? "[]");
}

export const MATERIAL_LIMIT = 250_000;

export function confirmsResearchSave(result: unknown, articleId: string) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const ack = result as Record<string, unknown>;
  return !("error" in ack) && ack.articleId === articleId &&
    typeof ack.changed === "boolean" && typeof ack.selected === "boolean" && typeof ack.reduced === "boolean" &&
    (ack.visibility === "public" || ack.visibility === "summary-only" || ack.visibility === "withdrawn") &&
    (ack.ledger === null || ack.ledger === "upsert" || ack.ledger === "remove");
}

export type SummaryChoice = "" | "keep" | "replace" | "derive";

function changesEvidence(initial: ResearchDraft, draft: ResearchDraft) {
  return initial.material?.kind !== draft.material?.kind || initial.material?.text !== draft.material?.text;
}

export function summaryReviewMode(initial: ResearchDraft, draft: ResearchDraft, currentSummary: string) {
  if (!currentSummary.trim()) return "none";
  if (changesEvidence(initial, draft)) return "withdraw";
  if (initial.structure === draft.structure) return "none";
  try {
    return canonical(parseStructure(initial.structure)) === canonical(parseStructure(draft.structure)) ? "none" : "review";
  } catch {
    // The submit path reports the invalid template before making any request.
    return "none";
  }
}

// Capture the editor's decision and the research correction under one version.
export function researchSubmission(initial: ResearchDraft, draft: ResearchDraft,
  currentSummary: string, choice: SummaryChoice, replacement: string, sourceMaterial = "") {
  const fields: ReturnType<typeof researchChanges> & { summary?: string } = researchChanges(initial, draft);
  if (fields.researchMaterial && draft.material && draft.material.text.length > MATERIAL_LIMIT) {
    throw new SummaryReviewError("补核材料超过 " + MATERIAL_LIMIT + " 字符，请精简后再发布。");
  }
  if (!currentSummary.trim()) return { fields };
  if (replacement.trim() !== currentSummary.trim() && (!fields.research || choice !== "replace")) {
    throw new SummaryReviewError("还有未提交的概要草稿。请继续更正，或明确放弃草稿。");
  }
  if (!fields.research) return { fields };
  if (choice === "derive") return { fields, clear: ["summary"] };
  // New source text invalidates prior free-form conclusions. Keep the server's
  // automatic withdrawal and require a separate review before re-adding one.
  if (changesEvidence(initial, draft)) {
    throw new SummaryReviewError("补核材料已改变。请选择撤销人工概要，再根据新材料复核。");
  }
  if (choice === "keep") return { fields };
  if (choice !== "replace") throw new SummaryReviewError("请核对人工概要，选择处理方式后再发布。");
  const summary = replacement.trim();
  if (summary.length > SUMMARY_LIMIT) {
    throw new SummaryReviewError("概要超过 " + SUMMARY_LIMIT + " 字符，已保留全文。请精简后再发布。");
  }
  if (!summary || summary === currentSummary.trim()) {
    throw new SummaryReviewError("请填写修改后的概要。如需保留原文，请选择保留。");
  }
  // Do not copy an entire private source or a verbatim evidence excerpt into
  // a public field by mistake. This cannot replace an editor's review.
  const compact = (s: string) => s.replace(/\s+/gu, " ").trim();
  const publicText = compact(summary);
  const copied = (value: string) => !!compact(value) && publicText.includes(compact(value));
  // parseStructure already restricts the depth, shape and types of all pairs.
  function includesQuote(node: unknown): boolean {
    if (!node || typeof node !== "object") return false;
    if ("quote" in node && typeof node.quote === "string") {
      return compact(node.quote).length >= 12 && copied(node.quote);
    }
    return Object.values(node).some(includesQuote);
  }
  if (copied(sourceMaterial) || copied(draft.material?.text ?? "") ||
      includesQuote(parseStructure(initial.structure)) || includesQuote(fields.research)) {
    throw new SummaryReviewError("概要包含材料原文或引文，请改写为经核实的公开概述。");
  }
  return { fields: { ...fields, summary } };
}

// The override version increments even when the public projection is unchanged.
export function needsResearchRefresh(savedFrom: number | null, current: unknown) {
  return savedFrom !== null && !(typeof current === "number" && Number.isSafeInteger(current) && current > savedFrom);
}
