import { z } from "zod";
import { RESEARCH_CLAIMS } from "@aihot/contracts/research";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { EditorialResearchMaterialSchema } from "../research/editorial-material.ts";

// Admin edits allow only supplied portions of the template. An explicit null or
// [] clears a member, while missing the entire shape is not a correction.
const nonblank = z.string().refine(s => s.trim().length > 0);
const label = z.object({ value: nonblank, quote: nonblank }).strict();
// The stored support map keeps exactly one excerpt per label.
const labels = z.array(label).max(8).refine(list => new Set(list.map(entry => entry.value)).size === list.length);
const claim = z.object({ text: nonblank, quote: nonblank }).strict();
const claims = z.partialRecord(z.enum(RESEARCH_CLAIMS.map(c => c.key)), claim.nullable());
const ResearchEditSchema = z.object({
  areas: labels, foci: labels, evidenceStages: labels,
  documentType: label.nullable(), origin: label.nullable(), clinicalPhase: label.nullable(), claims,
}).partial().strict().refine(v => Object.entries(v).some(([key, value]) =>
  key === "claims" ? Object.keys(v.claims ?? {}).length > 0 : value !== undefined));

const FieldsSchema = z
  .object({
    title: z.string().max(300).refine(s => s.trim().length > 0),
    summary: z.string().max(2000),
    reason: z.string().max(1000),
    category: z.enum(CATEGORY_KEYS as unknown as [string, ...string[]]),
    tags: z.array(z.string().max(60)).max(20),
    relevance: z.enum(["pass", "block"]),
    selected: z.boolean(),
    silent: z.boolean(),
    research: ResearchEditSchema,
    researchMaterial: EditorialResearchMaterialSchema.nullable(),
    researchBibliography: z.object({
      doi:z.string().nullable(), pmid:z.string().nullable(), authors:z.array(z.string().max(200)).max(50), journal:z.string().max(300).nullable(),
      publishedDate:z.string().nullable(), publicationTypes:z.array(z.string().max(200)).max(10), isPreprint:z.boolean().nullable(),
    }).strict(),
  })
  .partial()
  .strict();

const ClearSchema = z.array(FieldsSchema.keyof());

export function parseOverrideInput(fields: unknown, clear: unknown) {
  const edits = FieldsSchema.safeParse(fields ?? {});
  const removals = ClearSchema.safeParse(clear ?? []);
  // Do not echo untrusted keys or private source fragments in HTTP errors.
  if (!edits.success || !removals.success) {
    const message = "修正字段、来源依据或清除列表格式无效，请核对后重试。";
    const issues = [{ code: "custom", path: [!edits.success ? "fields" : "clear"], message }];
    throw Object.assign(new Error(message), { statusCode: 400, issues });
  }
  if (!Object.values(edits.data).some(v => v !== undefined) && !removals.data.length) {
    throw Object.assign(new Error("请提交修正字段或明确要清除的字段。"), { statusCode: 400 });
  }
  return edits.data;
}
