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
