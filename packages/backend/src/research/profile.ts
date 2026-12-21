import { parsePublicationInstant } from "@aihot/contracts/publication-time";
import type { Bibliography, ResearchProfile, ResearchClaim } from "@aihot/contracts/research";
import { RESEARCH_AREAS, RESEARCH_FOCI, DOCUMENT_TYPES, EVIDENCE_STAGES, SOURCE_ORIGINS, RESEARCH_CLAIMS } from "@aihot/contracts/research";
import { collapseWhitespace } from "../lib/text.ts";
import { scientificText } from "./material.ts";

const string = (v: unknown, max = 400): string | null => typeof v === "string" && v.trim() ? collapseWhitespace(scientificText(v)).slice(0, max) : null;
const strings = (v: unknown, max = 50): string[] => Array.isArray(v) ? [...new Set(v.map(x => string(x, 200)).filter((x): x is string => !!x))].slice(0, max) : [];
// Preserve source order: identical abbreviations can name different authors.
const authorNames = (v: unknown): string[] => Array.isArray(v) ? v.map(x => string(x, 200)).filter((x): x is string => !!x).slice(0, 50) : [];
const record = (v: unknown): Record<string, any> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : {};
export function normalizeDoi(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const doi = value.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "").toLowerCase();
  return /^10\.\d{4,9}\/[^\s<>"{}]+$/.test(doi) && doi.length <= 200 ? doi : null;
}
export function normalizeBibliography(value: unknown): Bibliography {
  const v = record(value);
  const rawDate = typeof v.publishedDate === "string" ? v.publishedDate.trim() : "";
  const date = /^\d{4}-\d{2}-\d{2}(?:$|[Tt ])/.test(rawDate) && parsePublicationInstant(rawDate) ? rawDate.slice(0, 10) : null;
  return {
    doi: normalizeDoi(v.doi), pmid: typeof v.pmid === "string" && /^\d{1,12}$/.test(v.pmid) ? v.pmid : null,
    authors: authorNames(v.authors), journal: string(v.journal, 300), publishedDate: date,
    publicationTypes: strings(v.publicationTypes, 10), isPreprint: typeof v.isPreprint === "boolean" ? v.isPreprint : null,
  };
}
/** MED can repeat a normalized print date as firstPublicationDate. When
 * the issue itself only supplies a month, that repetition is not independent
 * evidence for day one. Do not substitute indexing or deposit timestamps. */
export function hasOnlyPmcIssueMonth(item: unknown): boolean {
  const v = record(item), j = record(v.journalInfo);
  if (v.source !== "MED") return false;
  if (typeof v.firstPublicationDate !== "string" || typeof j.printPublicationDate !== "string" ||
      typeof j.dateOfPublication !== "string") return false;
  const first = v.firstPublicationDate.trim();
  const match = /^(\d{4})-(0[1-9]|1[0-2])-01$/.exec(first);
  if (!match || first !== j.printPublicationDate.trim()) return false;
  // Only independent support for this exact calendar day resolves an issue placeholder.
  if (typeof v.electronicPublicationDate === "string" && first === v.electronicPublicationDate.trim()) return false;
  const [, year, month] = match;
  const label = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ")[Number(month) - 1];
  return j.dateOfPublication.trim().toLowerCase() === year + " " + label
    && (j.yearOfPublication == null || j.yearOfPublication === year || j.yearOfPublication === Number(year))
    && (j.monthOfPublication == null || j.monthOfPublication === Number(month)
      || j.monthOfPublication === month || j.monthOfPublication === String(Number(month)));
}
/** The source's own bibliographic record only; never read identifiers from references. */
export function europePmcBibliography(item: unknown): Bibliography {
  const v = record(item);
  const authors = record(v.authorList).author;
  const types = strings(record(v.pubTypeList).pubType, 10);
  return normalizeBibliography({
    doi: v.doi, pmid: v.pmid ?? (v.source === "MED" ? v.id : null),
    authors: Array.isArray(authors) ? authors.map(a => {
      const author = record(a), firstName = string(author.firstName, 200), lastName = string(author.lastName, 200);
      return firstName && lastName ? firstName + " " + lastName : string(author.collectiveName, 200) || string(author.fullName, 200);
    }) : string(v.authorString)?.split(/,\s*/) ?? [],
    journal: record(record(v.journalInfo).journal).title,
    publishedDate: hasOnlyPmcIssueMonth(v) ? null : v.firstPublicationDate,
    publicationTypes: types,
    isPreprint: /PPR/.test(String(v.source)) || types.some(t => /preprint/i.test(t)),
  });
}
export function bibliographyPresent(b: Bibliography): boolean { return !!(b.doi || b.pmid || b.journal || b.publishedDate || b.authors.length); }

export interface ResearchMaterial { title: string; bodyText?: string | null; excerpt?: string | null; bibliography?: Bibliography | null; fullText?: boolean; materialKind?: ResearchProfile["materialKind"]; }
export function materialBasis(material: ResearchMaterial): ResearchProfile["basis"] {
  const text = (material.bodyText || material.excerpt || "").trim();
  if (text.length < 100) return "title";
  // Reference-list extraction is common on journal landing pages. It cannot support a research note.
  const citations = (text.match(/\b10\.\d{4,9}\//g) || []).length;
  const referenceStart = /^(?:(?:references|bibliography)\b|参考文献)/i.test(text);
  const studyText = /\b(?:abstract|methods|we (?:investigat|exam|evaluat|found|show|report)|our (?:study|results)|results|conclusions|experimental approach)\b|摘要|研究方法|研究结果|结论/i.test(text);
  if (referenceStart || (citations >= 3 && !studyText)) return "insufficient";
  return material.fullText ? "fulltext" : "abstract";
}
const areaPatterns: Record<string, RegExp> = {
  discovery: /drug discover|drug design|screening|lead compound|target identification|药物发现|分子设计|筛选|靶点发现/i,
  mechanisms: /mechanis|signaling|pharmacolog|toxic|作用机制|药理|毒理/i,
  "formulation-pk": /pharmacokinetic|drug delivery|formulation|制剂|药代|递送/i,
  translation: /\bclinical (?:trial|stud|research)|randomi[sz]ed|translational research|临床试验|临床研究|转化研究/i,
};
const focusPatterns: Record<string, RegExp> = {
  "tcm-natural-products": /traditional Chinese medicine|Chinese herbal|herbal medicine|natural products?|ethnopharmacolog|phytochemic|中药|方剂|药用植物|天然产物/i,
  "ai-pharma": /artificial intelligence|machine learning|deep learning|neural network|AI[- ](?:driven|based)|AI.?药|人工智能|机器学习|深度学习/i,
};
const pharmacy = /drug|pharmac|medicine|medicinal|traditional Chinese herb|bioactiv|therap|treat(?:ment|ed)|disease|cancer|anti[- ]?(?:tumou?r|inflamm|viral|bacterial)|arthritis|diabet|endometritis|药|治疗|疾病|肿瘤/i;
const nonPharmacyUse = /\b(?:agrochem\w*|agricultur\w*|herbicid\w*|crops?|weeds?|insecticid\w*|pesticid\w*|ecolog\w*|ecosystems?|bioremediation|plant (?:toxicity|disease|pathogens?|protection)|plants?\s+(?:treated|treatment)|treatment\s+of\s+plants?|food (?:preserv\w*|packaging|production|applications?)|seed germination|rice (?:resistance|disease|bacterial blight))\b|农业|农用|农药|除草|植物(?:毒性|病害|病原)|水稻抗病|食品(?:保鲜|防腐|加工)|生态/i;
const pharmacyTask = /\b(?:pharmac\w*|pharmaceutical\w*|ethnopharmac\w*|toxicolog\w*|drug (?:discovery|design|development|delivery|safety|metabolism)|medicinal chemistry|pharmacokinetics|pharmacodynamics|analgesic\w*|anesthetic\w*|antidiabet\w*|antihyperglyc\w*|antidepress\w*|anticonvuls\w*|anti[- ]?(?:cancer|tumou?r|inflamm\w*|infective\w*)|(?:antimicrobial|anti[- ]?(?:bacterial|viral|fungal)) (?:drugs?|drug candidates?))\b|药物(?:发现|设计|研发|开发|递送|安全|代谢)|药理|药学|药代|制剂|毒理|镇痛|麻醉|抗(?:癌|肿瘤|炎|糖尿病|抑郁|惊厥)|抗感染药/i;
const medicinalQuality = /(?:traditional Chinese medicine|Chinese herbal medicine|herbal medicine|medicinal plants?|中药|草药|药用植物).{0,160}(?:quality control|chemical profil\w*|quality evaluat\w*|质量(?:控制|评价)|成分分析)|(?:quality control|quality evaluat\w*|质量(?:控制|评价)).{0,160}(?:herbal|medicinal|中药|草药|药用植物)/i;
const drugIntervention = /\b(?:drugs?|herbal (?:extracts?|medicine|preparations?)|plant extracts?)\b.{0,100}\b(?:administer\w*|intervention|treat(?:ment|ed|ing)|therap\w*)\b|\b(?:administer\w*|received|intervention|oral)\b.{0,100}\b(?:drugs?|herbal (?:extracts?|medicine|preparations?))\b|(?:给药|口服|服用).{0,60}(?:药物|中药|草药)/i;
const backgroundUse = /\b(?:background|concomitant|rescue|prior|previous|excluded?|without|no drugs?)\b|背景|既往|排除|未给药|无药物/i;
const taskNotPerformed = /\b(?:not|never)\s+(?:(?:yet|directly|specifically)\s+){0,2}(?:investigated|studied|evaluated|assessed|examined|tested|performed|conducted)\b|\bno\b.{0,80}\b(?:was|were)\s+(?:performed|conducted|investigated|studied|evaluated|assessed|tested)\b|未(?:研究|评估|考察|检测|开展)|不涉及药/i;
const aiNotApplied = /\b(?:not|never)\s+(?:(?:yet|actually|directly|explicitly)\s+){0,2}(?:used|applied|implemented|trained|built|developed)\b|\b(?:no|without)\s+(?:any\s+)?(?:artificial intelligence|machine[- ]learning|deep[- ]learning|neural networks?|AI)\b|未(?:使用|应用|采用).{0,20}(?:人工智能|机器学习|深度学习)|没有应用AI/i;
const aiTerms = /artificial intelligence|machine[- ]learning|deep[- ]learning|neural network|language model|transformer|AI[- ](?:driven|based)|人工智能|机器学习|深度学习|神经网络/i;
const prospectOnly = /\b(?:future|prospect|outlook|potential for|could|may|might|will|promise)\b|展望|未来|有望|可能|建议/i;
const implemented = /\b(?:we|authors|researchers|investigators|studies|study)\s+(?:(?:have|also|successfully|previously)\s+){0,2}(?:used|applied|developed|trained|evaluated|implemented|built|constructed|tested|validated)\b|\b(?:was|were|has been|have been)\s+(?:used|applied|developed|trained|evaluated|implemented|built|constructed|tested|validated)\b|(?:本研究|我们|研究者)(?:采用|使用|开发|训练|评估|构建|验证)/i;
const biomedicalAiTask = /drug (?:discover|design|screen|develop)|virtual screening|therapeutic (?:antibodies|antibody|proteins?)|antibody drugs?|spontaneous pain|pain behavio\w*|药物|药研|虚拟筛选|治疗(?:性)?抗体|抗体药|疼痛行为/i;
const scopeClauses = (text: string) => text.split(/[.!?。；;\n]|\b(?:but|whereas|however)\b|但是|然而/i);
const currentTaskText = (sentence: string) => {
  const prospective = prospectOnly.exec(sentence);
  return prospective ? sentence.slice(0, prospective.index) : sentence;
};
/** A disease, patient, medicinal plant or antibacterial cue alone also occurs in agriculture. */
export function explicitPharmacyTask(text: string): boolean {
  return scopeClauses(text).some(sentence => {
    // A prospective pharmacy application cannot turn a demonstrated crop/food use into a drug task.
    const current = currentTaskText(sentence).replace(/\b(?:non[- ]pharmac\w*|drug[- ]free)\b|非药(?:物|理)|无药物/gi, "");
    if (taskNotPerformed.test(current) || /^\s*(?:previous|prior|background|earlier)\b|^\s*(?:既往|背景)/i.test(current)) return false;
    return pharmacyTask.test(current) || medicinalQuality.test(current) || drugIntervention.test(current) && !backgroundUse.test(current) && !nonPharmacyUse.test(current);
  });
}
export function focusSupported(focus: string, quote: string, material: ResearchMaterial): boolean {
  const text = `${material.title}\n${material.bodyText || material.excerpt || ""}`;
  if (focus === "ai-pharma") return !outsidePharmacy(text) && !outsidePharmacy(quote)
    && (explicitPharmacyTask(text) || scopeClauses(text).some(sentence => biomedicalAiTask.test(currentTaskText(sentence))))
    && scopeClauses(quote).some(sentence => aiTerms.test(sentence) && !aiNotApplied.test(sentence) && !outsidePharmacy(sentence) && (!prospectOnly.test(sentence) || implemented.test(sentence)));
  const naturalCue = /traditional Chinese|herbal|natural product|phytochem|ethnopharmac|plant|extract|granules?|decoction|isolated from|中药|天然|植物|颗粒|提取|方剂/i.test(quote);
  return naturalCue && pharmacy.test(text) && !outsidePharmacy(text);
}
export function outsidePharmacy(text: string): boolean {
  return nonPharmacyUse.test(text) && !explicitPharmacyTask(text);
}
export const isPublisherBriefType = (type: string) => /^(?:News|News In Brief|Research Highlight|News and Views|News & Views)$/i.test(type);
const isSecondary = (b: Bibliography) => b.publicationTypes.some(isPublisherBriefType);
export function baselineResearch(material: ResearchMaterial): ResearchProfile {
  const bibliography = normalizeBibliography(material.bibliography);
  const basis = materialBasis(material);
  const text = `${material.title}\n${basis === "insufficient" ? "" : material.bodyText || material.excerpt || ""}`;
  return {
    version: 1, bibliography,
    areas: RESEARCH_AREAS.filter(v => areaPatterns[v.key]!.test(material.title)).map(v => v.key),
    foci: RESEARCH_FOCI.filter(v => focusPatterns[v.key]!.test(text) && focusSupported(v.key, material.title, material)).map(v => v.key),
    documentType: bibliography.publicationTypes.some(t => /review/i.test(t)) ? "review"
      : bibliography.publicationTypes.some(t => /methods?-article|method|resource/i.test(t)) ? "methods-resources"
      : isSecondary(bibliography) ? "news-policy"
      : bibliography.publicationTypes.some(t => /^(?:Article|Research Article|Journal Article|Clinical Trial)$/i.test(t)) ? "original-research" : null,
    evidenceStages: [], clinicalPhase: null,
    origin: isSecondary(bibliography) ? "secondary"
      : (bibliography.doi || bibliography.pmid) && bibliography.journal ? "primary" : "unknown",
    basis, materialKind: basis === "title" ? "title" : basis === "insufficient" ? "unusable" : material.fullText ? "fulltext" : material.materialKind ?? (isSecondary(bibliography) ? "publisher-summary" : "paper-abstract"),
    status: basis === "title" || basis === "insufficient" ? "insufficient" : "pending",
    claims: Object.fromEntries(RESEARCH_CLAIMS.map(c => [c.key, null])) as Record<ResearchClaim, null>,
  };
}
const stagePatterns: Record<string, RegExp> = {
  computational: /\b(?:in silico|computational|molecular docking|machine[- ]learning|deep[- ]learning|neural network|language models?|transformer|density functional|virtual screening|simulation|artificial intelligence)\b|计算模拟|分子对接|虚拟筛选|机器学习|人工智能/i,
  "in-vitro": /\bin vitro\b|cell (?:line|culture)|cultured cells|[A-Z0-9-]+ cells|体外|细胞系|细胞实验/i,
  animal: /\b(?:mice|mouse|rats|rat|rodent models?|animal model|zebrafish)\b|小鼠|大鼠|动物模型|斑马鱼/i,
};
const completedAssay = /\b(?:measured|assessed|determined|confirmed|validated|performed|observed|revealed|showed|yielded)\b/i;
const incompleteAssay = /\b(?:planned|proposed|pending|awaiting|awaits?|remains?|remained)\b|\bto\s+be\b|\b(?:no|not|never|cannot|\w+n['’]t)\b.*\b(?:measured|assessed|determined|confirmed|validated|performed|observed|revealed|showed|yielded)\b/i;
/** Plural phrases need a completed result, rather than broadening a keyword to future plans. */
function completedPluralStage(value: string, quote: string): boolean {
  const plural = value === "animal" ? /\banimal models\b/i
    : value === "computational" ? /\bmolecular dynamics simulations\b/i : null;
  if (!plural) return false;
  return quote.split(/[.!?。；;]/).some(sentence => {
    // A later possible benefit does not erase an already reported experiment or result.
    const current = currentTaskText(sentence);
    return plural.test(current)
      && (completedAssay.test(current) || /\b(?:achieved|indicated|tested|evaluated|conducted|demonstrated)\b/i.test(current))
      && !incompleteAssay.test(current)
      && !/\b(?:no|not|never|without|cannot|\w+n['’]t|lacked|lacking|required|needed|necessary)\b/i.test(current);
  });
}
const normalized = (v: string) => collapseWhitespace(scientificText(v)).toLowerCase();
// Allocation alone can mean a dataset split or animal groups. Require a
// clinical cue in the citation and evidence of actual research in the body.
const humanAllocation = /\b(?:(?:enrolled|randomi[sz]ed|recruited) (?:\d+ )?(?:patients|participants|volunteers)(?![\u2019\x27]? (?:data|records?|samples?|charts?|images?))|(?:patients|participants|volunteers) (?:were |had been )?(?:enrolled|randomi[sz]ed|recruited))\b|患者入组|(?:患者|受试者)(?:被|按.{1,8})?随机分|(?:入组|纳入)(?:了)?\s*(?:\d+\s*(?:例|名)?\s*)?(?:患者|受试者)(?!的?(?:资料|数据|记录|病历|样本))/i;
const clinicalStudy = /\b(?:clinical (?:trials?|stud(?:y|ies))|randomi[sz]ed (?:controlled )?trials? (?:in|of|among) (?:\d+ )?(?:patients|participants|adults|volunteers))\b|临床(?:试验|研究)/i;
const studyActivity = /\b(?:conducted|performed|enrolled|recruited|received|measured|completed|underwent|compared|evaluated|demonstrated|found|observed|showed|reported|assessed|administered)\b|开展了?|入组|纳入|给予|接受|比较了|观察了|结果显示|证实|发现/i;
const nonTrialContext = [
  /\b(?:never|not) (?:yet )?(?:conduct|perform|initiate|start|complete|undertake|enrol|recruit|randomi[sz]e)\b|\bno (?:\w+ ){0,4}trials? (?:were|was) (?:conducted|performed|initiated)\b/i,
  /\b(?:without|before|requires?|needs?|future|propose[ds]?|plan(?:s|ned)?|protocol|design of|warrants?|will|should|would|could|might)\b.{0,65}\b(?:clinical (?:trial|stud)|phase[- ]|enroll|randomi[sz]|recruit)/i,
  /\b(?:no|not|never)\b(?: (?:a|an|yet|such|any|in|further|human|randomi[sz]ed|controlled|double-blind|placebo-controlled|prospective|large|eligible)){0,6} (?:clinical (?:trial|stud)|phase[- ]|(?:patients|participants|volunteers) (?:were |had been )?(?:enrolled|randomi[sz]ed|recruited)|enroll|randomi[sz]|recruit)/i,
  /\b(?:trials?|study|studies|patients|participants)\b.{0,55}\b(?:not|never|no longer|wasn't|weren't|hasn't|haven't) (?:yet )?(?:been )?(?:initiated|conducted|performed|started|undertaken|enrolled|recruited|randomi[sz]ed)\b/i,
  /\b(?:trials?|study|studies|patients|participants)\b.{0,45}\b(?:planned|pending|proposed|needed|required|warranted|will|should|would|protocol)\b/i,
  /(?:尚无|未曾|未能|未开展|未进行|未实施|未入组|未纳入|没有|未来|计划|拟|需开展|建议|有待|将开展).{0,35}(?:临床|患者|入组|受试者)|临床(?:研究|试验).{0,25}(?:尚未|未开展|未进行|未实施|有待|仍待|方案|计划中)/,
  /\b(?:mice|rats?|mouse|rodents?|animals?|preclinical|simulated|virtual patients|training set|test set|validation set)\b|小鼠|大鼠|动物|模拟试验|虚拟患者|训练集|测试集|验证集/i,
];
const priorStudies = /\b(?:prior|previous|earlier|historical|background)\b.{0,40}\b(?:trials?|studies|study)\b|\b(?:this|our) (?:systematic )?review\b|既往.{0,16}(?:临床|试验)|本综述/i;

// Check the surrounding sentence, even when only "phase II study" was
// quoted. A cited trial may be part of a review, but not the present trial.
const labOnly = /\b(?:in[- ]vitro|ex[- ]vivo|cell(?:ular)? (?:cultures?|lines?|assays?)|cultured cells?)\b|体外(?:细胞|研究|实验|试验)|细胞(?:培养|实验|株|系)/i;
const reusedTrial = [
  /\b(?:using|used|trained on|applied to|analy[sz]ed|analy[sz]ing)\b.{0,55}\b(?:trials?|study)\s+(?:data|records?|samples?|datasets?)\b/i,
  /(?:利用|基于|使用|分析).{0,35}临床(?:研究|试验)的?(?:数据|病历|记录|样本)/,
  /\b(?:published|archived|pre[- ]?existing|external)\b.{0,80}\b(?:trials?|study|studies|data|records?)\b/i,
  /\b(?:(?:secondary|post[- ]hoc|pooled) analys(?:is|es)|re[- ]?analy[sz](?:ed|ing|is)|(?:data|records?|datasets?|results|samples?) (?:from|of|derived from))\b.{0,85}\b(?:trials?|study|studies)\b/i,
  /\b(?:trials?|study|studies)\b.{0,45}\b(?:dataset|database|data set|previously published|secondary analysis)\b/i,
  /(?:已发表|既有|历史|存档|二次分析|再分析|引用|汇总分析).{0,45}(?:临床|试验|患者|数据)|(?:试验|临床研究).{0,30}(?:二次分析|再分析|数据库)/,
];
const humanParticipants = /\b(?:patients?|participants?|adults?|volunteers?|human subjects?)\b(?!['’]? (?:data|records?|samples?|images?|charts?))|患者|受试者/i;

// A phase must qualify the actual trial, not a group number or metabolic phase.
const englishPhase = /\bphase[\s-]+(IV|III|II|I|[1-4])(?:\s*\/\s*(IV|III|II|I|[1-4]))?[\s-]+(?:(?:randomi[sz]ed|controlled|clinical|multicent(?:re|er)|open-label|double-blind|placebo-controlled)[,\s-]+){0,6}(?:trials?|study)\b/i;
const chinesePhase = /(?:第\s*|(?<![\da-z/]))(IV|III|II|I|[1-4])(?:\s*\/\s*(IV|III|II|I|[1-4]))?\s*期(?:随机|对照|双盲|多中心)*临床(?:研究|试验)/i;
const phaseFormat = /^(?:I|II|III|IV|1|2|3|4)(?:\/(?:I|II|III|IV|1|2|3|4))?$/;
const canonicalPhase = (phase: string) => phase.toUpperCase().split("/").map(part =>
  ({ I: "1", II: "2", III: "3", IV: "4" } as Record<string, string>)[part] ?? part).join("/");

function explicitPhase(text: string): string | null {
  const match = englishPhase.exec(text) ?? chinesePhase.exec(text);
  return match ? canonicalPhase([match[1], match[2]].filter(Boolean).join("/")) : null;
}

function clinicalSupport(quote: string, body: string, type: ResearchProfile["documentType"], phase?: string): boolean {
  const citation = normalized(quote);
  const start = body.indexOf(citation);
  if (start < 0) return false;
  const boundary = /[.!?。！？；;]/;
  let offset = 0;
  for (const part of citation.split(boundary)) {
    const pos = start + offset;
    offset += part.length + 1;
    const fragment = part.trim();
    if (!fragment) continue;
    // A partial word can turn "preclinical" into "clinical".
    if (/\w/.test(part[0]!) && /\w/.test(body[pos - 1] ?? "")) continue;
    if (/\w/.test(part.at(-1)!) && /\w/.test(body[pos + part.length] ?? "")) continue;
    const reviewedTrials = type === "review" && /\bclinical evidence\b.{0,120}\bstudies were\b.{0,80}\btrials\b/i.test(fragment)
      && !prospectOnly.test(fragment) && !/\b(?:absent|unavailable|lacking|no|not|never)\b|\bin vitro\b/i.test(fragment);
    const citedPhase = explicitPhase(fragment);
    if (phase ? citedPhase !== canonicalPhase(phase)
      : !humanAllocation.test(fragment) && !clinicalStudy.test(fragment) && !citedPhase && !reviewedTrials) continue;

    // Read past both ends of the quote to catch omitted negations, plans
    // and truncated compound phases. The title cannot override the abstract.
    let left = pos, right = pos + part.length;
    while (left > 0 && !boundary.test(body[left - 1]!)) left--;
    while (right < body.length && !boundary.test(body[right]!)) right++;
    const sentence = body.slice(left, right);
    if (nonTrialContext.some(pattern => pattern.test(sentence))) continue;
    if (phase && explicitPhase(sentence) !== citedPhase) continue;
    if (citedPhase && !clinicalStudy.test(sentence) && !humanParticipants.test(sentence)
      && !/\brandomi[sz]ed (?:controlled )?trials?\b/i.test(sentence)) continue;
    if (type !== "review" && reusedTrial.some(pattern => pattern.test(sentence))) continue;
    if (type !== "review" && labOnly.test(sentence) && !humanAllocation.test(sentence)) continue;
    if (type !== "review" && !humanAllocation.test(sentence) && !studyActivity.test(sentence)) continue;
    if (type !== "review" && priorStudies.test(sentence)) continue;
    return true;
  }
  return false;
}

export type ResearchSupport = Record<string, string>;
export type ResearchRejections = Record<string, string>;
// Keep offsets stable while folding full-width digits and mathematical signs.
// Avoid NFKC here: x² and x2, for example, are not the same observation.
// Quote offsets require a length-preserving transform.
function numericSymbols(text: string): string {
  return text.replace(/[０-９．％＋－＜＞＝]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[−‐‑]/g, "-");
}

function numericForm(text: string): string {
  return numericSymbols(text.toLowerCase());
}

const measureUnits = [
  ["day", /^(?:days?\b|天|日)/],
  ["week", /^(?:(?:weeks?|wks?)\b|周|星期)/],
  ["month", /^(?:(?:months?|mos?)\b|个月|月)/],
  ["year", /^(?:(?:years?|yrs?)\b|年|岁)/],
  ["hour", /^(?:(?:hours?|hrs?|h)\b|小时)/],
  ["minute", /^(?:(?:minutes?|mins?)\b|分钟)/],
  ["second", /^(?:(?:seconds?|secs?)\b|秒)/],
  ["mg", /^(?:mg\b|毫克)/], ["kg", /^(?:kg\b|千克|公斤)/], ["g", /^(?:g\b|克)/],
  ["km", /^(?:km\b|千米|公里)/], ["cm", /^(?:cm\b|厘米)/], ["mm", /^(?:mm\b|毫米)/],
  ["percent", /^(?:%|per *cent\b|percentage points?\b|个?百分点)/],
] as const;

type Quantity = { start: number; end: number; value: string; unit: string };
const decimal = (value: string) => value.replace(/^([+-]?)\./, (_, sign) => sign + "0.");

// Date formats may differ between the source and the Chinese note. Match
// the entire date, never its individual year, month and day as measurements.
function calendarDate(value: string): string | null {
  const parts = /^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?$/.exec(value);
  if (parts) return [parts[1], parts[2]!.padStart(2, "0"), parts[3]!.padStart(2, "0")].join("-");
  const named = /^(\d{1,2}) ([a-z]+) (\d{4})$/.exec(value);
  if (!named) return null;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const month = months.indexOf(named[2]!.slice(0, 3)) + 1;
  return month ? [named[3], String(month).padStart(2, "0"), named[1]!.padStart(2, "0")].join("-") : null;
}

// Parse a small region around the citation. Retain both ends of each value
// so that a clipped digit, sign, identifier or unit cannot support a new fact.
function quantities(text: string, from = 0, to = text.length): Set<string> {
  const tokens: Quantity[] = [];
  for (const match of text.matchAll(/\d{4}(?:-\d{2}-\d{2}|年\d{1,2}月\d{1,2}日)|\d{1,2} (?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?) \d{4}\b|(?:\d+(?:[ ,]\d{3}(?!\d))*(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/g)) {
    const pos = match.index, end = pos + match[0].length;
    const left = text.slice(Math.max(0, pos - 32), pos);
    const right = text.slice(end, end + 24);
    const point = /\b(days?|weeks?|months?|years?|hours?|minutes?)[ -]$/.exec(left);
    const code = /[a-zα-ω][a-zα-ω0-9]*-?$/.exec(left);
    const sign = /[+–-] ?$/.exec(left);
    const prefix = /(百分之|第) ?$/.exec(left);
    const token = { start: pos, end, value: decimal(match[0].replace(/[ ,]/g, "")), unit: "" };
    const date = calendarDate(match[0]);
    if (date) {
      token.value = date;
      token.unit = "date";
      tokens.push(token);
      continue;
    }
    if (/[×x] *10[-+]$/.test(left)) {
      token.start -= 1;
      token.value = text[token.start] + token.value;
      token.unit = "exponent";
    } else if (point) {
      token.unit = "at:" + point[1]!.replace(/s$/, "");
      token.start -= point[0].length;
    } else if (code && !/\d-to-$/.test(left)) {
      const suffix = /^[a-zα-ω][a-zα-ω0-9]*/.exec(right)?.[0] ?? "";
      token.start -= code[0].length;
      token.end += suffix.length;
      token.value = text.slice(token.start, token.end);
    } else if (prefix) {
      token.unit = prefix[1] === "第" ? "ordinal" : "percent";
      token.start -= prefix[0].length;
    } else if (sign && !/[\d%] *[-–] ?$|\d-to-$/.test(left)) {
      token.value = (sign[0].startsWith("+") ? "+" : "-") + token.value;
      token.start -= sign[0].length;
    }
    const rel = /(?:[<>]=?|[≤≥]) *$/.exec(text.slice(Math.max(0, token.start - 4), token.start));
    if (rel) token.start -= rel[0].length;
    const gap = /^ *-? */.exec(right)![0];
    for (const [kind, pattern] of measureUnits) {
      const unit = pattern.exec(right.slice(gap.length));
      if (!unit) continue;
      if (kind === "year" && /^(?:19|20)\d{2}$/.test(token.value) && unit[0] === "年") break;
      token.end = end + gap.length + unit[0].length;
      token.unit = (token.unit === "ordinal" ? "at:" : "") + kind;
      break;
    }
    if (!code && !token.unit && /^[a-zα-ω](?![a-zα-ω])/.test(right)) {
      token.value += right[0];
      token.end++;
    }
    tokens.push(token);
  }
  // English leads with the shared unit ("days 3, 7 and 14"). Chinese
  // ordinals and ranges carry it at the end ("第3、7、14天", "6–12 h").
  for (let i = 1; i < tokens.length; i++) {
    const prev = tokens[i - 1]!, curr = tokens[i]!;
    const gap = text.slice(prev.end, curr.start).trim();
    if (!curr.unit && ((prev.unit.startsWith("at:") && /^(?:,|and|, and|to|[-–])$/.test(gap))
      || (prev.unit === "percent" && /^(?:至|到|[-–~～])$/.test(gap)))) {
      curr.unit = prev.unit;
      curr.start = prev.start;
    }
  }
  for (let i = tokens.length - 2; i >= 0; i--) {
    const curr = tokens[i]!, next = tokens[i + 1]!;
    const gap = text.slice(curr.end, next.start).trim();
    const range = /^(?:to|-to-|至|到|[-–—~～、±])$/.test(gap);
    const list = /^(?:,|and|, and|和)$/.test(gap) && /^(?:at:)?(?:day|week|month|year|hour|minute|second)$/.test(next.unit);
    if ((!range && !list) || !next.unit || (curr.unit && curr.unit !== "ordinal")) continue;
    curr.unit = next.unit;
    curr.end = next.end;
  }
  for (let i = 0; i < tokens.length; i++) {
    const curr = tokens[i]!;
    const at = /(?:\bat |在)$/.exec(text.slice(Math.max(0, curr.start - 4), curr.start));
    if ((!at && text[curr.start] !== "第") || !/^(?:day|week|month|year|hour|minute|second)$/.test(curr.unit)) continue;
    const mark = curr.start - (at?.[0].length ?? 0);
    for (let j = i; j < tokens.length && tokens[j]!.end === curr.end; j++) {
      const member = tokens[j]!;
      member.unit = "at:" + member.unit;
      member.start = mark;
    }
  }
  const whole = tokens.filter(q => q.start >= from && q.end <= to);
  const values = new Set(whole.map(q => q.unit + ":" + q.value));
  // A pair of individually supported percentages need not be a range.
  for (let i = 1; i < whole.length; i++) {
    const a = whole[i - 1]!, b = whole[i]!;
    if (a.unit !== "percent" || b.unit !== "percent") continue;
    if (a.end === b.end || a.start === b.start || /^(?:[-–—~～至到]|to)$/.test(text.slice(a.end, b.start).trim())) {
      values.add("range:" + a.value + ":" + b.value);
    }
  }
  return values;
}

function comparisons(text: string, before = "", after = ""): string[] {
  // Carry token boundaries across a quotation cut, never extra operators or
  // values. In particular, the P of CRP or P-gp is not a probability.
  const left = /[a-z0-9_α-ωａ-ｚ]-?$/.test(numericForm(before)) ? "x" : "";
  const right = /^-?[a-z0-9_α-ωａ-ｚ]/.test(numericForm(after)) ? "x" : "";
  const canonical = (left + numericForm(text) + right).replace(/ｐ/g, "p")
    .replace(/(?<![a-z0-9_α-ωａ-ｚ]-?)p(?:[-\s]value(?![a-z0-9_α-ωａ-ｚ])|\s*值)/g, "p")
    .replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/≤|<=/g,"≤").replace(/≥|>=/g,"≥");
  const flip: Record<string, string> = { "<": ">", ">": "<", "≤": "≥", "≥": "≤", "=": "=" };
  const values = [...canonical.matchAll(/(≤|≥|<|>|(?<=p\s?)=)\s*([+–-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)/g)]
    .map(m => {
      const isP = /(?<![a-z0-9_α-ωａ-ｚ]-?)p\s*$/.test(canonical.slice(Math.max(0, m.index - 4), m.index));
      return (isP ? "p" : "") + m[1]! + decimal(m[2]!.replace(/\s/g, "").replace(/–/g, "-"));
    });
  // Equivalent directions use a single P-first representation. Keep a
  // paired interval as well so bounds from two arms cannot be combined.
  for (const m of canonical.matchAll(/(?<![a-z0-9_.])((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*([≤≥<>=])\s*p(?!-?[a-z0-9_α-ωａ-ｚ])(?:\s*([≤≥<>=])\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?))?/g)) {
    const left = "p" + flip[m[2]!]! + decimal(m[1]!);
    values.push(left);
    if (m[3] && m[4]) values.push([left, "p" + m[3] + decimal(m[4])].sort().join("&"));
  }
  return values;
}
// Bind an adjacent qualifier to the same measured value. Check the context
// before accepting a quote: it may start just after "at least" or stop
// just before "以上". Do not infer numeric cutoffs for qualitative bands.
const ratePrefixes: readonly [string, RegExp][] = [
  ["min", /(?:\b(?:at least|(?:no|not) (?:less than|fewer than|under|below))|至少|(?:不|未)(?:少于|小于|低于)|大于或?等于|≥|>=)\s*(?:为\s*)?$/i],
  ["max", /(?:\b(?:at most|(?:no|not) (?:more than|greater than|over|above)|up to)|至多|最多|(?:不|未)(?:超过|多于|高于|大于)|小于或?等于|≤|<=)\s*(?:为\s*)?$/i],
  ["above", /(?:\b(?:more than|greater than|over|above|exceeding)|超过|多于|高于|大于|>)\s*(?:为\s*)?$/i],
  ["below", /(?:\b(?:less than|under|below|fewer than)|低于|少于|小于|不足|不到|<)\s*(?:为\s*)?$/i],
  ["approx", /(?:\b(?:about|approximately|approx\.?|around|roughly)|大约|约|≈|(?<![\d%]\s?)[~～])\s*(?:为\s*)?$/i],
  ["almost", /(?:\b(?:nearly|almost)|将近|接近于?|近)\s*$/i],
  ["high", /\bhigh[\s-]+$/i], ["mid", /\bmid[\s-]+$/i], ["low", /\blow[\s-]+$/i],
];
const rateSuffixes: readonly [string, RegExp][] = [
  ["min", /^\s*(?:以上|及以上|或以上|or (?:more|higher|above|greater)\b)/i],
  ["max", /^\s*(?:以下|及以下|或以下|or (?:less|lower|below|fewer)\b)/i],
  ["plus", /^\s*\+(?![\d/])/],
  ["approx", /^\s*(?:左右|上下)/],
  ["high", /^\s*(?:区间)?的?高段/], ["mid", /^\s*(?:区间)?的?中段/], ["low", /^\s*(?:区间)?的?低段/],
];

function rateQualifier(text: string, patterns: readonly [string, RegExp][]) {
  for (const [tag, pattern] of patterns) {
    const match = pattern.exec(text);
    if (match) return { tag, length: match[0].length };
  }
  return { tag: "", length: 0 };
}
// Match the value and its unit together. Preserve offsets so that a clipped
// quote cannot turn the tail of a decimal into a rate, or points into a rate.
function percentageValues(text: string, scopes: Set<string>, bounds?: { from: number; to: number }): Set<string> {
  const values = new Set<string>();
  const { from, to } = bounds ?? { from: 0, to: text.length };
  const source = numericSymbols(text);
  // Keep clipped tokens for pairing only. An excerpt containing just one
  // endpoint of an interval cannot support a standalone point estimate.
  const spans: { start: number; end: number; key: string }[] = [];
  function add(at: number, end: number, kind: string, first: string, last?: string) {
    if (at >= from && end <= to) {
      values.add(kind + first);
      if (last) values.add(kind + last);
    }
    const before = source.slice(Math.max(0, at - 40), at);
    const left = rateQualifier(before, ratePrefixes);
    const right = rateQualifier(source.slice(end, end + 40), rateSuffixes);
    const prior = before.slice(0, before.length - left.length);
    // A second modifier can reverse the inequality. Reject ambiguous combinations.
    const conflict = (left.tag && right.tag && !last) || /(?:\b(?:not|no|never)|未|不)\s*$/i.test(prior)
      || (left.tag && rateQualifier(prior, ratePrefixes).tag);
    const head = kind + first + ":" + left.tag;
    const key = last ? head + ".." + kind + last + ":" + right.tag : head + right.tag;
    spans.push({ start: at - left.length, end: end + right.length, key: conflict ? "" : key });
  }
  const measured = /(?<![\d.])(?:(\d+(?:\.\d+)?|\.\d+)\s*(?:[-–—~～至到]|to\b)\s*)?(\d+(?:\.\d+)?|\.\d+)\s*((?:percentage|per\s*cent|%)[\s-]*points?\b|个?百分点|%|per\s*cent\b)/gi;
  for (const match of source.matchAll(measured)) {
    const [whole, start, end, unit] = match;
    const before = source.slice(Math.max(0, match.index - 16), match.index);
    if (/\d(?:[,， ]|e[−+\-]?| *\/ *)$/i.test(before) && !/\d+\.\d+，$/.test(before)) {
      // Ambiguous numeric fragments cannot serve as evidence.
      if (!bounds) values.add("ambiguous");
      continue;
    }
    const kind = /point|百分点/i.test(unit!) ? "points" : "rate";
    add(match.index, match.index + whole.length, kind, start ?? end!, start ? end : undefined);
  }
  const prefixed = /百分之\s*(\d+(?:\.\d+)?|\.\d+)(?:\s*[-–—~～至到]\s*(\d+(?:\.\d+)?|\.\d+))?/g;
  for (const match of source.matchAll(prefixed)) {
    if (/^[,，]\d/.test(source.slice(match.index + match[0].length))) {
      if (!bounds) values.add("ambiguous");
      continue;
    }
    add(match.index, match.index + match[0].length, "rate", match[1]!, match[2]);
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 0; i < spans.length; i++) {
    const a = spans[i]!, next = spans[i + 1];
    const pair = next && /^(?:to|[-–—~～至到])$/i.test(source.slice(a.end, next.start).trim());
    const b = pair ? spans[++i]! : a;
    if (a.start < from || b.end > to || !a.key || !b.key) {
      if (!bounds) values.add("ambiguous");
      continue;
    }
    scopes.add(pair ? a.key + ".." + b.key : a.key);
  }
  return values;
}
// A single occurrence must support the quantities, units and comparisons
// together. A different occurrence may be embedded in a longer token.
function claimNumberIssue(text: string, quote: string, corpus: string): string | null {
  if (/百分之\s*[零〇一二三四五六七八九十百两]|[零〇一二三四五六七八九十百两]\s*[%％]/.test(text)) return "percentage-not-in-quote";
  const scopes = new Set<string>();
  const rates = [...percentageValues(text, scopes)];
  if (rates.includes("ambiguous")) return "percentage-not-in-quote";
  const claimed = [...quantities(numericForm(text))];
  const bounds = comparisons(text);
  if (!rates.length && !claimed.length && !bounds.length) return null;
  const excerpt = normalized(quote);
  let issue = "percentage-not-in-quote";
  for (let at = corpus.indexOf(excerpt); at !== -1; at = corpus.indexOf(excerpt, at + 1)) {
    const start = Math.max(0, at - 40), end = at + excerpt.length;
    const context = corpus.slice(start, end + 40);
    const from = at - start, to = end - start;
    const citedScopes = new Set<string>();
    if (rates.length) {
      const reported = percentageValues(context, citedScopes, { from, to });
      if (!rates.every(n => reported.has(n))) continue;
    }
    if (issue === "percentage-not-in-quote") issue = "numbers-not-in-quote";
    const cited = quantities(numericForm(context), from, to);
    if (!claimed.every(n => cited.has(n))) continue;
    if (![...scopes].every(key => citedScopes.has(key))) {
      issue = "percentage-not-in-quote";
      continue;
    }
    if (!bounds.length) return null;
    issue = "comparison-not-in-quote";
    const supported = new Set(comparisons(excerpt, context.slice(0, from), context.slice(to)));
    if (bounds.every(b => supported.has(b))) return null;
  }
  return issue;
}
// Quotes and claims have already had one scientificText pass. Resolve at
// most one extra layer of markup and require the stored form to be stable
// when publication validates it again. Keep the original raw length limits.
function stableClaimPart(value: string): string | null {
  if (!/[<&]/.test(value)) return value;
  const clean = collapseWhitespace(scientificText(value));
  if (!clean || (/[<&]/.test(clean) && collapseWhitespace(scientificText(clean)) !== clean)) return null;
  return clean;
}

// Abstain unless one complete sentence and one unqualified Chinese claim
// have the same explicit subject or named groups. These are conflicts with
// the cited excerpt, not inferences about uncited parts of the paper.
function narrowClaimIssue(text: string, quote: string, body: string): string | null {
  // Ignore layout spaces only at token boundaries, never inside numerals.
  const claim = numericForm(text).replace(/ ?[。.]$/, "");
  const perGroup = /^每组 ?(?:纳入|入组) ?(\d+) ?人$/.exec(claim);
  const direction = /^(完成率|应答率|缓解率) ?(上升|升高|增加|下降|降低|减少) ?(\d+(?:\.\d+)?) ?%$/.exec(claim);
  const improvement = /^(监测|研究|分析|调查) ?(?:证实|确认) ?(?:出现|存在) ?改善$/.exec(claim);
  const groups = /^([ab]) ?组 ?(\d+(?:\.\d+)?) ?% ?[，,] ?([ab]) ?组 ?(\d+(?:\.\d+)?) ?%$/.exec(claim);
  if (!perGroup && !direction && !improvement && !groups) return null;

  const sentence = normalized(quote);
  const at = body.indexOf(sentence);
  if (at < 0 || !sentence.endsWith(".") || (at > 0 && !/[.?!。！？] $/.test(body.slice(at - 2, at)))
    || (at + sentence.length < body.length && body[at + sentence.length] !== " ")
    || body.indexOf(sentence, at + 1) !== -1) return null;

  if (perGroup) {
    const total = /^the (?:survey|study|trial) (?:included|enrolled) (?:a total of )?(\d+) participants\.$/.exec(sentence)
      ?? /^a total of (\d+) participants were (?:enrolled|included)\.$/.exec(sentence);
    if (total && total[1] === perGroup[1]) return "per-group-count-not-in-quote";
  }
  if (improvement) {
    const noEvidence = /^the (monitoring|study|analysis|survey) (?:failed to|did not) (?:show|demonstrate) improvement(?: in this (?:survey|study))?\.$/.exec(sentence);
    const subjects: Record<string, string> = { monitoring: "监测", study: "研究", analysis: "分析", survey: "调查" };
    if (noEvidence && subjects[noEvidence[1]!] === improvement[1]) return "negation-conflict";
  }
  if (direction) {
    const change = /^the (?:observed )?(completion|response|remission) rate (rose|increased|fell|decreased) by (\d+(?:\.\d+)?) ?(?:percent|%)\.$/.exec(sentence);
    if (change && change[3] === direction[3]) {
      const label = change[1] === "completion" ? "完成率" : change[1] === "response" ? "应答率" : "缓解率";
      const rose = change[2] === "rose" || change[2] === "increased";
      if (label === direction[1] && rose !== /^(?:上升|升高|增加)$/.test(direction[2]!)) return "rate-direction-conflict";
    }
  }
  if (groups && groups[1] !== groups[3]) {
    const rates = /^the rate was (\d+(?:\.\d+)?) ?(?:percent|%) in group ([ab]) and (\d+(?:\.\d+)?) ?(?:percent|%) in group ([ab])\.$/.exec(sentence);
    if (rates && rates[2] !== rates[4] && Number(rates[1]) !== Number(rates[3])) {
      const reversed = groups[1] === rates[2] ? [rates[3], rates[1]] : [rates[1], rates[3]];
      if (groups[2] === reversed[0] && groups[4] === reversed[1]) return "group-rate-conflict";
    }
  }
  return null;
}

export function researchReady(profile: ResearchProfile): boolean {
  const c = profile.claims;
  return profile.documentType === "review" ? !!(c.object && c.results)
    : profile.documentType === "original-research" || profile.documentType === "methods-resources" ? !!(c.object && c.methods && c.results)
    : !!(c.object && c.results);
}
/** Accept only claims accompanied by a verbatim excerpt from the material read by the model. */
export function validateResearchExtraction(value: unknown, material: ResearchMaterial): { profile: ResearchProfile; support: ResearchSupport; rejections: ResearchRejections } {
  const profile = baselineResearch(material);
  const support: ResearchSupport = {};
  const rejections: ResearchRejections = {};
  if (profile.status === "insufficient") return { profile, support, rejections: { material: "insufficient-material" } };
  const v = record(value);
  const clinicalBody = normalized(material.bodyText || material.excerpt || "");
  const corpus = `${normalized(material.title)} ${clinicalBody}`.trim();
  const supported = (input: unknown, key: string): Record<string, any> | null => {
    const entry = record(input);
    if (!input) return null;
    // Never turn a clipped quotation into apparently complete evidence.
    if (typeof entry.quote === "string" && entry.quote.length > 500) { rejections[key] = "quote-too-long"; return null; }
    const quote = string(entry.quote, 500);
    if (!quote || normalized(quote).length < 12) { rejections[key] = "quote-missing-or-too-short"; return null; }
    if (!corpus.includes(normalized(quote))) { rejections[key] = "quote-not-in-material"; return null; }
    support[key] = quote;
    return entry;
  };
  const doc = supported(v.documentType, "documentType");
  if (doc && DOCUMENT_TYPES.some(x => x.key === doc.value)) {
    const known = profile.documentType;
    if ((known === "review" || known === "news-policy" || known === "methods-resources") && doc.value !== known) { delete support.documentType; rejections.documentType = "conflicts-with-source-metadata"; }
    else profile.documentType = doc.value;
  }
  const origin = supported(v.origin, "origin");
  if (origin && SOURCE_ORIGINS.some(x => x.key === origin.value)) profile.origin = origin.value;
  // The publisher's own metadata outranks an inferred role from the text it reports.
  if (isSecondary(profile.bibliography)) { profile.origin = "secondary"; profile.documentType = "news-policy"; }
  for (const [field, vocabulary] of [["areas", RESEARCH_AREAS], ["foci", RESEARCH_FOCI], ["evidenceStages", EVIDENCE_STAGES]] as const) {
    const values: string[] = [];
    for (const entry of Array.isArray(v[field]) ? v[field].slice(0, 8) : []) {
      const value = record(entry).value;
      if (!vocabulary.some(x => x.key === value)) { rejections[`${field}.${String(value ?? "invalid")}`] = "unsupported-value"; continue; }
      const accepted = supported(entry, `${field}.${value}`);
      if (!accepted) continue;
      if (field === "foci" && !focusSupported(value, String(accepted.quote), material)) { delete support[`${field}.${value}`]; rejections[`${field}.${value}`] = "outside-topic-boundary"; continue; }
      if (field === "evidenceStages") {
        const quote = String(accepted.quote);
        const cellOnly = value === "animal" && /\b(?:murine|mouse|rat)[ -](?:derived[ -])?(?:cell|macrophage|fibroblast)|(?:mice|mouse|rat)\s+cell|小鼠.*细胞/i.test(quote) && !/\b(?:treated|administered|injected|in vivo|animal model|mice were|rats were)\b|动物模型|体内|给药/i.test(quote);
        // A completed biophysical binding assay is in vitro; an assay suggested for later is not.
        const measuredSpr = value === "in-vitro" && quote.split(/[.!?。；;]/).some(sentence => /\bsurface plasmon resonance\b/i.test(sentence) && completedAssay.test(sentence) && !prospectOnly.test(sentence) && !incompleteAssay.test(sentence));
        const matches = value === "clinical"
          ? clinicalSupport(quote, clinicalBody, profile.documentType)
          : !cellOnly && (stagePatterns[value]!.test(quote) || completedPluralStage(value, quote) || measuredSpr);
        if (!matches) { delete support[`${field}.${value}`]; rejections[`${field}.${value}`] = "stage-not-supported"; continue; }
      }
      values.push(value);
    }
    // Deterministic topic hints remain useful while the model leaves a facet empty.
    if (values.length || field !== "areas") (profile[field] as string[]) = [...new Set(values)];
  }
  const phase = supported(v.clinicalPhase, "clinicalPhase");
  if (phase && profile.documentType === "original-research" && profile.origin === "primary"
    && profile.evidenceStages.includes("clinical") && typeof phase.value === "string" && phaseFormat.test(phase.value)
    && clinicalSupport(String(phase.quote), clinicalBody, profile.documentType, phase.value)) {
    profile.clinicalPhase = phase.value;
  }
  if (phase && !profile.clinicalPhase) { delete support.clinicalPhase; rejections.clinicalPhase = "phase-requires-original-clinical-study"; }
  for (const c of RESEARCH_CLAIMS) {
    const entry = supported(record(v.claims)[c.key], `claims.${c.key}`);
    if (entry && typeof entry.text === "string" && entry.text.length > (c.key === "results" ? 800 : 600)) { delete support[`claims.${c.key}`]; rejections[`claims.${c.key}`] = "claim-too-long"; continue; }
    const initial = entry && string(entry.text, c.key === "results" ? 800 : 600);
    if (!initial) continue;
    const key = `claims.${c.key}`;
    const text = stableClaimPart(initial);
    const quote = stableClaimPart(support[key]!);
    if (!quote || !text) { delete support[key]; rejections[key] = "unstable-claim-markup"; continue; }
    support[key] = quote;
    const numberIssue = claimNumberIssue(text, quote, corpus);
    if (numberIssue) { delete support[key]; rejections[key] = numberIssue; continue; }
    const issue = narrowClaimIssue(text, quote, clinicalBody);
    if (issue) { delete support[`claims.${c.key}`]; rejections[`claims.${c.key}`] = issue; continue; }
    if ((!profile.evidenceStages.includes("clinical") || profile.documentType === "review") && /临床疗效|临床有效|患者获益|已获批|治愈/.test(text)) { delete support[`claims.${c.key}`]; rejections[`claims.${c.key}`] = "unsupported-clinical-conclusion"; continue; }
    if (c.key === "limitations" && /未(?:报告|说明|提供|提及)|没有(?:报告|说明|提供)|not (?:reported|provided|described)/i.test(text) && !/not (?:reported|provided|described)|未(?:报告|说明|提供|提及)/i.test(quote)) { delete support[`claims.${c.key}`]; rejections[`claims.${c.key}`] = "material-scope-is-not-study-limitation"; continue; }
    if (c.key === "results" && /bibliometric|scientometric|文献计量/i.test(corpus) && /证实.*(?:药效|疗效|治疗效果)|验证.*(?:药效|疗效)|改善.*(?:疾病|症状)/.test(text) && /bibliometric|publication|citation|trend|hotspot|文献|趋势|热点/i.test(quote)) { delete support[`claims.${c.key}`]; rejections[`claims.${c.key}`] = "bibliometric-is-not-efficacy"; continue; }
    profile.claims[c.key] = text;
  }
  profile.status = researchReady(profile) ? "ready" : "pending";
  return { profile, support, rejections };
}
/** Stored/manual public profiles are still allowlisted; private extraction evidence is separate. */
export function publicResearch(value: unknown, fallback: ResearchProfile): ResearchProfile {
  const v = record(value);
  if (v.version !== 1) return fallback;
  const out = { ...fallback, bibliography: fallback.bibliography, claims: { ...fallback.claims } };
  const pick = (values: unknown, vocab: readonly { key: string }[]) => strings(values, 8).filter(x => vocab.some(y => y.key === x));
  out.areas = pick(v.areas, RESEARCH_AREAS) as ResearchProfile["areas"];
  out.foci = pick(v.foci, RESEARCH_FOCI) as ResearchProfile["foci"];
  out.evidenceStages = pick(v.evidenceStages, EVIDENCE_STAGES) as ResearchProfile["evidenceStages"];
  out.documentType = DOCUMENT_TYPES.some(x => x.key === v.documentType) ? v.documentType : null;
  out.origin = SOURCE_ORIGINS.some(x => x.key === v.origin) ? v.origin : "unknown";
  out.basis = ["fulltext", "abstract", "title", "insufficient"].includes(v.basis) ? v.basis : fallback.basis;
  out.status = ["ready", "pending", "insufficient"].includes(v.status) ? v.status : fallback.status;
  out.clinicalPhase = out.documentType === "original-research" && out.origin === "primary"
    && !isSecondary(out.bibliography) && out.evidenceStages.includes("clinical")
    && typeof v.clinicalPhase === "string" && phaseFormat.test(v.clinicalPhase) ? v.clinicalPhase : null;
  for (const c of RESEARCH_CLAIMS) out.claims[c.key] = string(record(v.claims)[c.key], 800);
  out.status = researchReady(out) ? "ready" : "pending";
  if (out.basis === "title" || out.basis === "insufficient") { out.evidenceStages = []; out.clinicalPhase = null; out.claims = fallback.claims; out.status = "insufficient"; }
  return out;
}

/** Recheck stored/editorial quotes whenever the projection is rebuilt, including source updates. */
export function supportedStoredResearch(value: unknown, evidence: unknown, material: ResearchMaterial): ResearchProfile {
  return validateStoredResearch(value, evidence, material).profile;
}

/** Material changes also discard obsolete private quotes, rather than keeping stale support. */
export function validateStoredResearch(value: unknown, evidence: unknown, material: ResearchMaterial) {
  const v = record(value), quotes = record(evidence);
  if (v.version !== 1) return validateResearchExtraction(undefined, material);
  const extraction: Record<string, unknown> = {};
  for (const field of ["areas", "foci", "evidenceStages"] as const) {
    extraction[field] = strings(v[field], 8).map(value => ({ value, quote: quotes[`${field}.${value}`] }));
  }
  for (const field of ["documentType", "origin", "clinicalPhase"] as const) {
    extraction[field] = { value: v[field], quote: quotes[field] };
  }
  extraction.claims = Object.fromEntries(RESEARCH_CLAIMS.map(c => [c.key, { text: record(v.claims)[c.key], quote: quotes[`claims.${c.key}`] }]));
  return validateResearchExtraction(extraction, material);
}

/** Admin corrections use the same evidence gate and fail visibly instead of dropping invalid edits. */
export function validateAdminResearch(value: unknown, material: ResearchMaterial) {
  const v = record(value);
  const accepted = validateResearchExtraction(v, material);
  const invalid: string[] = [];
  for (const field of ["areas", "foci", "evidenceStages"] as const) {
    for (const entry of Array.isArray(v[field]) ? v[field] : []) {
      if (!(accepted.profile[field] as string[]).includes(record(entry).value) || !accepted.support[`${field}.${record(entry).value}`]) invalid.push(field);
    }
  }
  // Automatic metadata may match the edit even when its submitted quote was rejected.
  for (const key of ["documentType", "origin", "clinicalPhase"] as const) {
    const supplied = record(v[key]).value;
    if (supplied && (accepted.profile[key] !== supplied || !accepted.support[key])) invalid.push(key);
  }
  for (const c of RESEARCH_CLAIMS) if (record(record(v.claims)[c.key]).text && !accepted.profile.claims[c.key]) invalid.push(c.key);
  if (invalid.length) throw Object.assign(new Error(`来源依据不足，无法发布：${[...new Set(invalid)].join("、")}。请填写已获取材料中的原文片段。`), { statusCode:400 });
  return accepted;
}
