import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { scientificText } from "@aihot/backend/research/material";
import {
  baselineResearch, normalizeBibliography, publicResearch, validateAdminResearch,
  validateResearchExtraction, validateStoredResearch,
} from "@aihot/backend/research/profile";

const bibliography = normalizeBibliography({
  journal: "Fixture journal", doi: "10.1234/fixture", publicationTypes: ["Journal Article"],
});
function fixture(quote: string, phase?: string, phaseQuote = quote, fullSentence = quote) {
  const material = {
    title: "Source record", bibliography,
    bodyText: fullSentence + " The article describes the study population and explicitly lists its outcomes and methodological limitations.",
  };
  const input = {
    evidenceStages: [{ value: "clinical", quote }],
    ...(phase ? { clinicalPhase: { value: phase, quote: phaseQuote } } : {}),
  };
  return { material, input, ...validateResearchExtraction(input, material) };
}

for (const [name, quote] of [
  ["animal allocation", "Mice were randomized to four groups for the animal study."],
  ["animal allocation in Chinese", "小鼠随机对照实验未涉及任何人体研究。"],
  ["randomized split", "All available patient records were randomized into training and test sets."],
  ["planned study", "A phase II clinical trial will be needed to confirm these results."],
  ["trial protocol", "This is a protocol for a phase III clinical trial."],
  ["negative trial statement", "The randomized clinical trial was not conducted."],
  ["prospective Chinese study", "下一步拟开展第2期临床试验，仍需确认。"],
  ["planned testing", "A clinical trial is warranted to confirm the results."],
  ["unperformed trial", "This phase II clinical trial was never conducted."],
  ["not yet conducted", "A phase II clinical trial has not yet been conducted."],
  ["plan", "We plan to conduct a phase II clinical trial."],
  ["future action", "We will conduct a phase II clinical trial."],
  ["proposal", "A phase II clinical trial should be conducted."],
  ["future evaluation", "A phase II clinical trial will evaluate safety."],
  ["not performed in Chinese", "本研究尚未进行第2期临床试验以考察其疗效。"],
  ["not performed, reversed", "在本次研究中，第2期临床试验未进行。"],
  ["virtual patients", "The phase II clinical trial was simulated with virtual patients."],
  ["simulated trial records", "We trained a model on simulated phase II clinical trial records."],
  ["nonclinical substring", "The preclinical trial was conducted in an isolated model."],
  ["explicit nonperformance", "We did not conduct a phase II clinical trial, although tests showed an improved outcome."],
  ["patient records", "We randomized patients’ records before analyzing the data."],
  ["data-only study", "本研究纳入了300例患者的病历，仅分析这些资料。"],
  ["background study", "Prior clinical trials were cited as background for this analysis."],
] as const) test("evidence: reject " + name, () => {
  const result = fixture(quote, "II");
  assert.deepEqual(result.profile.evidenceStages, []);
  assert.equal(result.profile.clinicalPhase, null);
  assert.equal(result.rejections["evidenceStages.clinical"], "stage-not-supported");
  assert.equal(result.support["evidenceStages.clinical"], undefined);
});

test("evidence: source context prevents a partial quote bypassing a negation or a plan", () => {
  const quote = "randomized phase II clinical trial";
  for (const source of ["No " + quote + " was performed.", "A " + quote + " is planned."]) {
    const result = fixture(quote, "II", quote, source);
    assert.deepEqual(result.profile.evidenceStages, []);
    assert.equal(result.profile.clinicalPhase, null);
    assert.throws(() => validateAdminResearch(result.input, result.material), /来源依据不足.*clinicalPhase/);
    const stored = { ...baselineResearch(result.material), evidenceStages: ["clinical"], clinicalPhase: "II" };
    const checked = validateStoredResearch(stored, { "evidenceStages.clinical": quote, clinicalPhase: quote }, result.material);
    assert.deepEqual(checked.profile.evidenceStages, []);
    assert.equal(checked.profile.clinicalPhase, null);
  }
});

for (const [name, quote, phase] of [
  ["ordinal group", "本临床试验观察了第2组入组患者，总体结果相似。", "2"],
  ["drug metabolism", "In the clinical trial we measured phase I metabolism in plasma.", "I"],
  ["unsupported subphase", "The phase IVa clinical trial enrolled participants.", "IV"],
  ["future phase", "The clinical trial enrolled patients. A phase III trial is planned.", "III"],
  ["compound phase", "We enrolled patients in a phase I/II clinical trial.", "I"],
  ["different phase", "We enrolled patients in a phase II clinical trial.", "III"],
] as const) test("evidence: preserve the clinical stage without inferring a phase from " + name, () => {
  const result = fixture(quote, phase);
  assert.deepEqual(result.profile.evidenceStages, ["clinical"]);
  assert.equal(result.profile.clinicalPhase, null);
  assert.equal(result.support.clinicalPhase, undefined);
  assert.equal(result.rejections.clinicalPhase, "phase-requires-original-clinical-study");
});

test("evidence: retain source-supported English, Chinese and combined phases", () => {
  for (const [quote, phase] of [
    ["We enrolled patients in a randomized phase II clinical trial.", "II"],
    ["The phase 2 trial enrolled participants and reported clinical outcomes.", "II"],
    ["Patients were enrolled in a phase I/II clinical trial.", "1/2"],
    ["本次开展的第2期临床试验纳入了成年患者。", "2"],
    ["In this phase III randomized controlled trial, we found no significant difference.", "III"],
    ["The phase II trial enrolled patients and found no clinical benefit.", "II"],
    ["We found no clinical benefit in our phase II clinical trial.", "II"],
    ["We conducted a phase II clinical trial, but no patient benefited.", "II"],
    ["A phase II trial enrolled 20 patients. Future studies are needed.", "II"],
  ] as const) {
    const out = fixture(quote, phase);
    assert.deepEqual(out.profile.evidenceStages, ["clinical"], quote);
    assert.equal(out.profile.clinicalPhase, phase, quote);
    assert.equal(out.support.clinicalPhase, quote);
  }
});

test("evidence: bibliographic secondary or unknown origin cannot carry a phase", () => {
  const { profile, material } = fixture("We enrolled patients in a randomized phase II clinical trial.", "II");
  const news = baselineResearch({ ...material, bibliography: { ...bibliography, publicationTypes: ["News"] } });
  assert.equal(publicResearch(profile, news).clinicalPhase, null);
  for (const origin of ["secondary", "unknown"]) {
    assert.equal(publicResearch({ ...profile, origin }, baselineResearch(material)).clinicalPhase, null);
  }
});

test("evidence: preserve animal evidence and withhold a clinical efficacy claim based on allocation alone", () => {
  const quote = "Mice were randomized to four groups for the animal study.";
  const { material, input } = fixture(quote);
  const result = validateResearchExtraction({ ...input,
    evidenceStages: [...input.evidenceStages, { value: "animal", quote }],
    claims: { results: { text: "已证实临床疗效。", quote } } }, material);
  assert.deepEqual(result.profile.evidenceStages, ["animal"]);
  assert.equal(result.profile.claims.results, null);
  assert.equal(result.rejections["claims.results"], "unsupported-clinical-conclusion");
});

test("evidence: a title or a clipped word cannot override the body", () => {
  for (const [quote, source] of [
    ["phase II clinical trial", "No phase II clinical trial was conducted."],
    ["clinical trial", "A preclinical trial was conducted."],
    ["clinical trial", "A clinical trial is under consideration."],
    ["clinical trial", "We enrolled 22 patients for an observational study."],
  ] as const) {
    const result = fixture(quote, "II", quote, source);
    const checked = validateResearchExtraction(result.input, { ...result.material, title: quote });
    assert.deepEqual(checked.profile.evidenceStages, []);
    assert.equal(checked.profile.clinicalPhase, null);
  }
});

test("evidence: an excerpt cannot reduce a compound clinical phase to its second part", () => {
  for (const separator of ["/", " / "]) {
    const source = "本次第I" + separator + "II期临床试验纳入了成年患者，正在分析样本。";
    const partial = fixture(source, "II", "II期临床试验纳入了成年患者");
    assert.deepEqual(partial.profile.evidenceStages, ["clinical"]);
    assert.equal(partial.profile.clinicalPhase, null);
    assert.equal(fixture(source, "I/II").profile.clinicalPhase, "I/II");
  }
});

test("evidence: explicit human allocation is sufficient for stage only", () => {
  for (const quote of [
    "We randomized 100 patients to treatment or placebo.",
    "本研究将120例患者随机分为标准治疗组和对照组。",
    "Patients were randomized to two treatment groups.",
    "本临床试验纳入了 20 名受试者，未观察到组间差异。",
  ]) {
    const result = fixture(quote);
    assert.deepEqual(result.profile.evidenceStages, ["clinical"], quote);
    assert.equal(result.profile.clinicalPhase, null);
  }
});

// The phase of a laboratory protocol or a cited dataset is not the phase of
// the study being summarized. Clipping the quote must not change that.
for (const [name, sentence, excerpt] of [
  ["laboratory phase", "We conducted a phase II study of drug stability in cultured cells in vitro.", "a phase II study"],
  ["phase with no human or clinical context", "We conducted a phase II study of compound stability.", "phase II study"],
  ["clinical label in cell assay", "We evaluated cell cultures in vitro using the phase II clinical trial protocol.", "phase II clinical trial"],
  ["archived trial", "We evaluated an algorithm using archived data from a published phase II clinical trial.", "phase II clinical trial"],
  ["published trial outcomes", "We compared results from published phase II clinical trials.", "phase II clinical trials"],
  ["secondary analysis", "We performed a secondary analysis of data from a phase II clinical trial.", "phase II clinical trial"],
  ["trial record as input", "We evaluated a prediction model using phase II clinical trial data.", "phase II clinical trial"],
  ["Chinese model inputs", "我们基于第2期临床试验数据开展了模型预测。", "第2期临床试验数据开展了模型预测"],
  ["trial dataset", "We evaluated a prediction model using data from a phase II clinical trial.", "phase II clinical trial"],
  ["reused Chinese data", "我们比较了来自已发表的第2期临床试验的数据。", "已发表的第2期临床试验的数据"],
  ["Chinese laboratory", "本研究开展了体外细胞实验并比较了第2期临床试验的结果。", "比较了第2期临床试验的结果"],
] as const) test("evidence: reject an unrelated phase in " + name, () => {
  for (const quote of [sentence, excerpt]) {
    const { material, input } = fixture(quote, "II", quote, sentence);
    const result = validateResearchExtraction({ ...input,
      claims: { results: { text: "已证实临床疗效。", quote } } }, material);
    assert.deepEqual(result.profile.evidenceStages, []);
    assert.equal(result.profile.clinicalPhase, null);
    assert.equal(result.profile.claims.results, null);
    assert.equal(result.rejections["claims.results"], "unsupported-clinical-conclusion");
    assert.equal(result.support.clinicalPhase, undefined);
    assert.throws(() => validateAdminResearch(input, material), /来源依据不足/);
    const stored = { ...baselineResearch(material), evidenceStages: ["clinical"], clinicalPhase: "II" };
    const checked = validateStoredResearch(stored, { "evidenceStages.clinical": quote, clinicalPhase: quote }, material);
    assert.deepEqual(checked.profile.evidenceStages, []);
    assert.equal(checked.profile.clinicalPhase, null);
  }
});

test("evidence: the sentence can establish human participation in a phase study", () => {
  for (const sentence of [
    "In this phase II study we enrolled patients and measured tolerability.",
    "We conducted a phase II study in adults with confirmed disease.",
    "This phase II study enrolled 25 participants.",
    "We conducted a phase II clinical study and found no benefit.",
  ]) {
    const result = fixture(sentence, "II");
    assert.deepEqual(result.profile.evidenceStages, ["clinical"], sentence);
    assert.equal(result.profile.clinicalPhase, "II", sentence);
  }
});

test("evidence: reported enrollment can accompany a laboratory endpoint", () => {
  const source = "In this phase II clinical trial, we enrolled 40 patients and measured ex vivo drug sensitivity.";
  for (const quote of [source, "phase II clinical trial"]) {
    const result = fixture(quote, "II", quote, source);
    assert.deepEqual(result.profile.evidenceStages, ["clinical"]);
    assert.equal(result.profile.clinicalPhase, "II");
  }
});

test("evidence: a review may cover published trials without acquiring a phase", () => {
  const quote = "This review assessed data from published phase II clinical trials.";
  const { input, material } = fixture(quote, "II");
  const result = validateResearchExtraction(input, { ...material,
    bibliography: { ...bibliography, publicationTypes: ["Review"] } });
  assert.deepEqual(result.profile.evidenceStages, ["clinical"]);
  assert.equal(result.profile.clinicalPhase, null);
});

for (const [name, source, text, excerpt] of [
  ["mathematical minus", "The reported ratio was 2e−5%.", "结果为5%。"],
  ["spaced fraction", "The reported ratio was 1 / 2%.", "结果为2%。"],
  ["prefix comma", "这组受试者的观察结果为百分之2,5。", "结果为2%。"],
  ["Chinese number and sign", "The exact rate was not measured.", "结果为二十%。"],
  ["comma decimal", "The observed rate was 2,5% in adults.", "结果为5%。"],
  ["clipped comma", "The observed rate was 2,5% in adults.", "结果为5%。", "5% in adults."],
  ["thousands separator", "The reported ratio was 12,500%.", "结果为500%。"],
  ["thin space", "The reported ratio was 12 500%.", "结果为500%。"],
  ["exponent", "The reported ratio was 2e-5%.", "结果为5%。"],
  ["fraction", "The reported ratio was 1/2%.", "结果为2%。"],
  ["prefix range", "Of the 20 subjects, 12% improved.", "结果为百分之12至20。"],
  ["points hyphen", "The change was 20%-points in adults.", "结果为20%。"],
  ["clipped unit suffix", "The change was 20 percent points in adults.", "结果为20%。", "The change was 20 percent p"],
  ["Chinese number without source", "The exact rate has not been measured.", "结果为百分之二十。"],
  ["participant count", "We observed 20 participants in this group.", "改善比例为20%。"],
  ["unrelated rate", "Among 20 cases, 15% reached the target.", "达标率为20％。"],
  ["unrelated range start", "Among 12 cases, 20% reached the target.", "达标率为12至20%。"],
  ["percentage points", "The change was 20 percentage points.", "变化为20%。"],
  ["percentage as points", "The change was 20 percent.", "变化为20个百分点。"],
  ["percentile", "The value was at the 20th percentile.", "结果为百分之20。"],
  ["fractional digits", "The decrease was .20% on average.", "结果下降了20%。"],
  ["clipped leading digit", "120% of the baseline was observed.", "结果为20%。", "20% of the baseline was observed."],
  ["clipped unit", "The difference was 20 percent points.", "结果为20%。", "The difference was 20 percent"],
  ["full-width digits", "We found 20 observations in total.", "结果为２０％。"],
  ["another value in the material", "There were 20 subjects. The margin was 20%.", "结果为20%。", "There were 20 subjects."],
] as const) test("evidence: percentage must be cited with its unit / " + name, () => {
  const quote = excerpt ?? source;
  const { material } = fixture(source);
  const input = { claims: { results: { text, quote } } };
  const stored = { ...baselineResearch(material), claims: { results: text } };
  for (const result of [
    validateResearchExtraction(input, material),
    validateStoredResearch(stored, { "claims.results": quote }, material),
  ]) {
    assert.equal(result.profile.claims.results, null);
    assert.equal(result.support["claims.results"], undefined);
    assert.equal(result.rejections["claims.results"], "percentage-not-in-quote");
  }
  assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布：results。/);
});

for (const [source, text, excerpt] of [
  ["The reported probability was P < 0.05 for this survey.", "结果P=0.05。"],
  ["The reported probability was P < 0.05 for this survey.", "结果P=0.05。", "0.05 for this survey."],
  ["The sample weighed 12.5 mg in the archive.", "重量为12.5千克。"],
  ["The sample weighed 12 mg in the archive.", "共纳入12人。"],
  ["The document identifier was CODE-17α.", "资料编号为CODE-17β。"],
  ["The duration was 12 ± 2 weeks in the survey.", "共纳入12人。"],
  ["The archive was examined at 2, 4 and 8 weeks.", "共纳入4人。"],
] as const) test("evidence: preserve statistical and measurement context / " + text + (excerpt ?? source), () => {
  const { material } = fixture(source);
  const result = validateResearchExtraction({ claims: { results: { text, quote: excerpt ?? source } } }, material);
  assert.equal(result.profile.claims.results, null);
  assert.equal(result.support["claims.results"], undefined);
});

for (const [source, text] of [
  ["The threshold was ≥ −1.20 in this survey.", "阈值≤−1.20。"],
  ["The threshold was > .5 in this survey.", "阈值<.5。"],
  ["The threshold was < 1.2e−3 in this survey.", "阈值>1.2e-3。"],
  ["The threshold was ＞ １．２ in this survey.", "阈值＜１．２。"],
] as const) test("evidence: comparison direction / " + source, () => {
  const { material } = fixture(source);
  const result = validateResearchExtraction({ claims: { results: { text, quote: source } } }, material);
  assert.equal(result.profile.claims.results, null);
  assert.equal(result.rejections["claims.results"], "comparison-not-in-quote");
});

for (const [name, source, text, excerpt] of [
  ["reverse percent range", "The reported range was 12 to 24 percent.", "比例为24%至12%。"],
  ["exponent as interval", "The score in the survey was 1.2 × 10−3.", "分数为1.2×10至3。"],
  ["date as count", "The survey began on 12 Mar 2024.", "研究共纳入12人。"],
  ["clipped duration", "The survey lasted 17 days in total.", "持续17天。", "The survey lasted 17"],
  ["clipped percent as count", "The archive reported 17% in total.", "共17人。", "The archive reported 17"],
  ["percent as count", "The archive reported 17% in total.", "共17人。"],
  ["time range as count", "The survey lasted 6–12 hours on average.", "共纳入6人。"],
  ["second point as count", "Data were collected on days 7 and 14.", "共14人。"],
  ["hyphenated time", "A 12-week assessment was scheduled.", "共12人。"],
  ["embedded identifier", "The document code was R3B4 in this archive.", "共4人。"],
  ["changed suffix", "The document code was CODE-17a in the report.", "编号为CODE-17b。"],
  ["en dash", "The score was –17 in the survey.", "分数为17。"],
  ["full-width digit substitution", "The survey included 17 participants.", "共纳入９９人。"],
  ["mixed-width substitution", "The survey included 17 participants.", "共纳入1７９人。"],
  ["clipped decimal", "The final score was 2.75 in the report.", "分数为75。", "75 in the report."],
  ["clipped trailing precision", "The final score was 2.75 in the report.", "分数为2。", "The final score was 2"],
  ["clipped leading digit", "There were 117 participants in the study.", "共17人。", "17 participants in the study."],
  ["fractional number", "The final score was .75 in the report.", "分数为75。"],
  ["exponent", "The final score was 2e−5 in the report.", "分数为5。"],
  ["clipped exponent", "The final score was 2e−5 in the report.", "分数为5。", "5 in the report."],
  ["thousands fragment", "There were 12,500 samples in the archive.", "共500份。", "500 samples in the archive."],
  ["minus dropped", "The score was -17 in the final report.", "分数为17。"],
  ["minus inserted", "The score was 17 in the final report.", "分数为−17。"],
  ["minus clipped", "The score was −17 in the final report.", "分数为17。", "17 in the final report."],
  ["isolated code", "The document code was CODE-17 in the archive.", "共17份。"],
  ["clipped code", "The document code was CODE-17 in the archive.", "共17份。", "17 in the archive."],
  ["changed identifier", "The document code was CODE-17 in the archive.", "编号为TEST-17。"],
  ["time unit", "The monitoring period lasted 17 days.", "持续17周。"],
  ["duration to timepoint", "The archive was monitored for 17 days.", "在第17天观察到变化。"],
  ["timepoint to score", "The value at day 17 was 38 after adjustment.", "第38天的值为17。"],
  ["spliced repeats", "The value was 17 at 238. The value was 17 at 2380.", "数值为17和23。", "The value was 17 at 23"],
] as const) test("evidence: require a whole cited quantity / " + name, () => {
  const { material } = fixture(source);
  const quote = excerpt ?? source;
  const input = { claims: { results: { text, quote } } };
  const stored = { ...baselineResearch(material), claims: { results: text } };
  for (const result of [
    validateResearchExtraction(input, material),
    validateStoredResearch(stored, { "claims.results": quote }, material),
  ]) {
    assert.equal(result.profile.claims.results, null);
    assert.equal(result.support["claims.results"], undefined);
    assert.equal(result.rejections["claims.results"], "numbers-not-in-quote");
  }
  assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布：results。/);
});

for (const [source, text, excerpt] of [
  ["The survey used a 12-to-24-month follow-up.", "随访12至24个月。"],
  ["The study lasted between 12 and 24 h.", "监测12至24小时。"],
  ["Records were inspected at 2, 4 and 8 weeks.", "在2、4、8周时收集资料。"],
  ["The document code was CODE‑17.", "档案编号为CODE-17。"],
  ["The archive was monitored for 8 wk.", "监测8周。"],
  ["The archive was monitored for 12 mo.", "监测12个月。"],
  ["The archive was monitored for 3 yrs.", "监测3年。"],
  ["The study began on 12 Mar 2024.", "研究开始于2024年3月12日。"],
  ["The archive began on 2020-04-12.", "开始于2020年04月12日。"],
  ["The age range was 17 to 34 years.", "年龄为17至34岁。"],
  ["The score was measured at 24 h.", "第24小时测量分数。"],
  ["The report shows P < .05 for this survey.", "结果P<0.05。"],
  ["The mean was 1.5 (95% CI, 1.0–2.0).", "均值为1.5，95%置信区间为1.0至2.0。"],
  ["The survey used a 12-week follow-up period.", "随访12周。"],
  ["The survey covered a 5-year period.", "覆盖5年。"],
  ["The survey used a 12-month follow-up period.", "随访12个月。"],
  ["The survey lasted 24 h after entry.", "调查持续24小时。"],
  ["The survey lasted 20 min after entry.", "调查持续20分钟。"],
  ["The survey lasted 6–12 hours on average.", "调查历时6小时至12小时。"],
  ["Data were collected on days 7 and 14.", "第7天和第14天收集数据。"],
  ["Data were collected on days 3, 7 and 14.", "第3、7、14天收集数据。"],
  ["The archive contained 12,345 entries.", "共12345条记录。"],
  ["The threshold was ≥ −1.20 in the survey.", "阈值≥−1.20。"],
  ["The survey included 17 participants.", "共纳入１７人。"],
  ["The score was ２．７５ in the final report.", "分数为2.75。"],
  ["The score was −17 in the final report.", "分数为-17。"],
  ["The observed ratio was -2.5e-3 in the report.", "比值为−2.5e−3。"],
  ["The score was 2.75 in the report. Later, 75 in the report.", "分数为75。", "75 in the report."],
  ["The document code was CODE-17 in the archive.", "档案编号为CODE-17。"],
  ["The marker IL-1β was measured in the samples.", "测量IL-1β。"],
  ["The monitoring period lasted 17 days.", "持续17天。"],
  ["The value at day 17 was 38 after adjustment.", "第17天的值为38。"],
  ["The range was 12-20 percent in the survey.", "比例为12至20%。"],
  ["The observed rate was 17 percent.", "比例为１７％。"],
] as const) test("evidence: keep intact quantities / " + source, () => {
  const { material } = fixture(source);
  const result = validateAdminResearch({ claims: { results: { text, quote: excerpt ?? source } } }, material);
  assert.equal(result.profile.claims.results, text);
});

for (const [quote, text] of [
  ["The activity was reduced by 25 percent.", "活性降低25%。"],
  ["The activity was reduced by 25 per cent.", "活性降低百分之25。"],
  ["组间差异的范围为百分之12至20。", "估计范围为12–20%。"],
  ["The estimated range was 12–20%.", "估计范围为12%至20%。"],
  ["The estimated range was 12 to 20 percent.", "估计范围为12至20％。"],
  ["The estimated range was 12%–20%.", "估计范围为12–20%。"],
  ["The response was 12.5 % in the group.", "该组应答率为12.5%。"],
  ["The change was 20 percentage points.", "变化为20个百分点。"],
  ["受试组的比例为百分之20。", "该组占20％。"],
  ["There were 20 participants in this group.", "该组共20人。"],
] as const) test("evidence: preserve supported units / " + quote, () => {
  const { material } = fixture(quote);
  const result = validateAdminResearch({ claims: { results: { text, quote } } }, material);
  assert.equal(result.profile.claims.results, text);
});

for (const [source, claim, accept] of [
  ["0.01 < P < 0.05", "0.01 > P < 0.05", false],
  ["0.02 < Ｐ < 0.07", "0.02 < P < 0.07", true],
  ["0.02 < P < 0.07", "0.02 ＞ Ｐ ＜ 0.07", false],
  ["0.02 < p < 0.07", "0.02 ＜ ｐ ＜ 0.07", true],
  ["0.02 < ｐ < 0.07", "0.02 ＞ p ＜ 0.07", false],
  ["0.01 ≤ P < 0.05", "0.01 < P < 0.05", false],
  ["0.01 < P < 0.05", "0.01 ≤ P < 0.05", false],
  ["0.01 < P < 0.05", "0.01 < P ≤ 0.05", false],
  ["0.05 > P > 0.01", "0.05 ≥ P > 0.01", false],
  ["0.01 < P < 0.02 and 0.03 < P < 0.05", "0.01 < P < 0.05", false],
  ["1e-3 < P < 0.05", "1e-3 ≤ P < 0.05", false],
  ["0.01 < P < 0.05", "0.01 < P < 0.05", true],
  [".01 ≤ p < .05", "0.01 ≤ P < 0.05", true],
  ["0.01 <= P < 0.05", "0.01 ≤ P < 0.05", true],
  ["0.05 > P > 0.01", "0.05 > P > 0.01", true],
  ["1e-3 < P < 0.05", "1e-3 < p < 0.05", true],
] as const) test("evidence: paired probability bounds / " + source + " vs " + claim, () => {
  const quote = "The reported interval was " + source + " in this study.";
  const { material } = fixture(quote);
  const text = "报告区间为 " + claim + "，需复核。";
  const input = { claims: { results: { text, quote } } };
  const checked = validateResearchExtraction(input, material);
  assert.equal(checked.profile.claims.results, accept ? text : null);
  assert.equal(checked.support["claims.results"], accept ? quote : undefined);
  if (accept) {
    const edited = validateAdminResearch(input, material);
    const read = validateStoredResearch(edited.profile, edited.support, material);
    assert.equal(read.profile.claims.results, text);
    assert.equal(read.support["claims.results"], quote);
  } else {
    assert.equal(checked.rejections["claims.results"], "comparison-not-in-quote");
    assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布/);
  }
});

for (const [label, quote, text, reason] of [
  ["total to each", "The study enrolled a total of 17 participants.", "每组纳入17人。", "per-group-count-not-in-quote"],
  ["survey to each", "The survey included 17 participants.", "每组纳入17人。", "per-group-count-not-in-quote"],
  ["negation dropped", "The monitoring failed to show improvement in this survey.", "监测证实出现改善。", "negation-conflict"],
  ["no evidence", "The analysis did not demonstrate improvement.", "分析确认存在改善。", "negation-conflict"],
  ["fall inverted", "The observed completion rate fell by 17 percent.", "完成率上升17%。", "rate-direction-conflict"],
  ["rise inverted", "The response rate increased by 2.5%.", "应答率下降2.5%。", "rate-direction-conflict"],
  ["two groups", "The rate was 17 percent in group A and 38 percent in group B.", "A组38%，B组17%。", "group-rate-conflict"],
  ["reverse order", "The rate was 38% in group B and 17% in group A.", "A组38%，B组17%。", "group-rate-conflict"],
] as const) test("evidence: reject explicit conflicts / " + label, () => {
  const { material } = fixture(quote);
  const input = { claims: { results: { text, quote } } };
  const stored = { ...baselineResearch(material), claims: { results: text } };
  for (const result of [
    validateResearchExtraction(input, material),
    validateStoredResearch(stored, { "claims.results": quote }, material),
  ]) {
    assert.equal(result.profile.claims.results, null);
    assert.equal(result.support["claims.results"], undefined);
    assert.equal(result.rejections["claims.results"], reason);
  }
  assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布：results。/);
});

for (const [label, quote, text, fullSentence] of [
  ["total", "The survey included 17 participants.", "共纳入17人。"],
  ["per arm", "The study enrolled 17 participants per group.", "每组纳入17人。"],
  ["allocation", "The study enrolled 34 participants, 17 in each group.", "每组纳入17人。"],
  ["tentative", "The monitoring failed to show improvement in this survey.", "监测未能证实出现改善。"],
  ["no change implied", "The analysis did not demonstrate improvement.", "尚无足够证据说明存在改善。"],
  ["affirmed", "The study did demonstrate improvement.", "研究确认存在改善。"],
  ["rise", "The response rate rose by 2.5%.", "应答率增加2.5%。"],
  ["fall", "The completion rate fell by 17 percent.", "完成率降低17%。"],
  ["both directions", "The completion rate fell by 17 percent, then rose by 17 percent.", "完成率先下降17%，再上升17%。"],
  ["two outcomes", "The response rate fell by 17 percent but the completion rate rose by 17 percent.", "完成率上升17%。"],
  ["clipped subject", "The completion rate fell by 17 percent.", "完成率上升17%。", "It is untrue that the completion rate fell by 17 percent. The completion rate rose by 17 percent."],
  ["reverse mention", "The rate was 17 percent in group A and 38 percent in group B.", "B组38%，A组17%。"],
  ["equal", "The rate was 17 percent in group A and 17 percent in group B.", "A组17%，B组17%。"],
] as const) test("evidence: preserve supported or qualified claims / " + label, () => {
  const { material } = fixture(quote, undefined, quote, fullSentence ?? quote);
  const result = validateAdminResearch({ claims: { results: { text, quote } } }, material);
  assert.equal(result.profile.claims.results, text);
});

for (const [label, source, quote, text, reason] of [
  ["bold rate", "The response rate fell by 23%.", "The <b>response</b> rate fell by 23%.", "应答率上升23%。", "rate-direction-conflict"],
  ["entity rate", "The response rate fell by 23%.", "The response&nbsp;rate fell by 23%.", "应答率上升 23 % 。", "rate-direction-conflict"],
  ["formatted decimal", "The response rate fell by 2.3%.", "The response rate fell by <em>2.3</em>%.", "应答率 升高 2.3 %。", "rate-direction-conflict"],
  ["escaped negative", "The analysis did not demonstrate improvement.", "The analysis &lt;i&gt;did not&lt;/i&gt; demonstrate improvement.", "分析确认存在改善。", "negation-conflict"],
  ["formatted scope", "The study enrolled 17 participants.", "The study enrolled <b>17</b> participants.", "每组纳入 17 人。", "per-group-count-not-in-quote"],
  ["formatted groups", "The rate was 12% in group A and 17% in group B.", "The rate was 12% in group <b>A</b> and 17% in group B.", "A 组 17 % ， B 组 12 %。", "group-rate-conflict"],
  ["split digits", "The study enrolled 17 participants.", "The study enrolled 17 participants.", "每组纳入 1 7 人。", "numbers-not-in-quote"],
  ["lost decimal", "The response rate fell by 2.3%.", "The response rate fell by 2.3%.", "应答率上升 23 %。", "percentage-not-in-quote"],
  ["formatted comparator", "The probability was P < 0.05 in this report.", "The probability was P &lt; <b>0.05</b> in this report.", "观察到P<0.05。", null],
  ["supported direction", "The response rate fell by 23%.", "The <b>response</b> rate fell by 23%.", "应答率下降 23 %。", null],
  ["supported decimal", "The response rate fell by 2.3%.", "The response&nbsp;rate fell by 2.3%.", "应答率下降 2.3 %。", null],
  ["qualified negative", "The analysis did not demonstrate improvement.", "The analysis &lt;i&gt;did not&lt;/i&gt; demonstrate improvement.", "分析未能确认存在改善。", null],
  ["actual per group", "The study enrolled 17 participants per group.", "The study enrolled <b>17</b> participants per group.", "每组纳入 17 人。", null],
  ["reordered groups", "The rate was 12% in group A and 17% in group B.", "The rate was 12% in group A and 17% in group B.", "B 组 17 %， A 组 12 %。", null],
] as const) test("evidence: editor and stored citations agree / " + label, () => {
  const { material } = fixture(source);
  const input = { claims: { results: { text, quote } } };
  const stored = { ...baselineResearch(material), claims: { results: text } };
  const extracted = validateResearchExtraction(input, material);
  const restored = validateStoredResearch(stored, { "claims.results": source }, material);
  for (const result of [extracted, restored]) {
    assert.equal(result.rejections["claims.results"], reason ?? undefined);
    assert.equal(result.profile.claims.results, reason ? null : text);
    assert.equal(result.support["claims.results"], reason ? undefined : source);
  }
  if (reason) {
    assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布：results。/);
  } else {
    const edited = validateAdminResearch(input, material);
    const read = validateStoredResearch(edited.profile, edited.support, material);
    assert.equal(read.profile.claims.results, text);
    assert.equal(read.support["claims.results"], source);
    assert.equal(read.rejections["claims.results"], edited.rejections["claims.results"]);
    assert.equal(read.profile.status, edited.profile.status);
  }
});

for (const [label, field, source, quote, text, expected, reason] of [
  ["decimal and italics", "results", "The probability in this test was P < 0.04.", "The probability in this test was P &amp;#60; &amp;lt;i&amp;gt;0.04&amp;lt;/i&amp;gt;.", "结果为P>0.04。", null, "comparison-not-in-quote"],
  ["literal comparison", "results", "The probability in this test was P < 0.04.", "The probability in this test was P < 0.04.", "结果为P<0.04。", "结果为P<0.04。", null],
  ["comparison preserved", "results", "The probability in this test was P < 0.04.", "The probability in this test was P &amp;#60; &amp;lt;i&amp;gt;0.04&amp;lt;/i&amp;gt;.", "结果为P&amp;#60;0.04。", "结果为P<0.04。", null],
  ["comparison claim", "results", "The probability in this test was P < 0.04.", "The probability in this test was P < 0.04.", "结果为P&amp;#62;0.04。", null, "comparison-not-in-quote"],
  ["claim digits", "results", "The response rate fell by 23%.", "The response rate fell by 23%.", "应答率上升&amp;#50;3%。", null, "rate-direction-conflict"],
  ["claim direction", "results", "The response rate fell by 23%.", "The response rate fell by 23%.", "应答&amp;lt;i&amp;gt;率&amp;lt;/i&amp;gt;上升23%。", null, "rate-direction-conflict"],
  ["quote direction", "results", "The response rate fell by 23%.", "The response &amp;lt;b&amp;gt;rate&amp;lt;/b&amp;gt; fell by 23%.", "应答率上升23%。", null, "rate-direction-conflict"],
  ["both formatted", "results", "The response rate fell by 23%.", "The response &amp;lt;b&amp;gt;rate&amp;lt;/b&amp;gt; fell by 23%.", "应答&amp;lt;i&amp;gt;率&amp;lt;/i&amp;gt;下降23%。", "应答率下降23%。", null],
  ["bibliometric tags", "results", "A bibliometric study reported more scientific articles.", "A bibliomet&amp;lt;i&amp;gt;ric&amp;lt;/i&amp;gt; study reported more scientific articles.", "论文证实了药物疗效。", null, "bibliometric-is-not-efficacy"],
  ["bibliometric entity", "results", "A bibliometric study reported more scientific articles.", "A bibliomet&amp;#114;ic study reported more scientific articles.", "论文证实了药物疗效。", null, "bibliometric-is-not-efficacy"],
  ["scope preserved", "limitations", "The limitations were not reported in the review.", "The limitations were not &amp;lt;i&amp;gt;reported&amp;lt;/i&amp;gt; in the review.", "综述未报告局限。", "综述未报告局限。", null],
  ["ampersand intact", "results", "The survey covered A & B.", "The survey covered A & B.", "调查覆盖 A & B。", "调查覆盖 A & B。", null],
  ["ampersand encoded", "results", "The survey covered A & B.", "The survey covered A &amp;amp; B.", "调查覆盖 A &amp;amp; B。", "调查覆盖 A & B。", null],
  ["unstable claim", "results", "The response rate fell by 23%.", "The response rate fell by 23%.", "应答&amp;amp;lt;i&amp;amp;gt;率&amp;amp;lt;/i&amp;amp;gt;下降23%。", null, "unstable-claim-markup"],
] as const) test("evidence: nested claim markup is stable / " + label, () => {
  const { material } = fixture(source);
  const input = { claims: { [field]: { text, quote } } };
  const key = "claims." + field;
  const extracted = validateResearchExtraction(input, material);
  assert.equal(extracted.profile.claims[field], expected);
  assert.equal(extracted.rejections[key], reason ?? undefined);
  assert.equal(extracted.support[key], expected ? source : undefined);
  const old = { ...baselineResearch(material), claims: { [field]: text } };
  const restored = validateStoredResearch(old, { [key]: quote }, material);
  assert.equal(restored.profile.claims[field], expected);
  assert.equal(restored.rejections[key], reason ?? undefined);
  if (reason) {
    assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布/);
  } else {
    const edited = validateAdminResearch(input, material);
    const read = validateStoredResearch(edited.profile, edited.support, material);
    assert.equal(read.profile.claims[field], expected);
    assert.equal(read.support[key], source);
    assert.equal(read.rejections[key], undefined);
  }
});

for (const expr of [
  "A<B<C with P=.05", "A<B<C (N = 230)",
  "A<B<C with n=10", "A<B<C in patients' responses", "A <B<C (n=20)", "A<B<C at t = 2",
  "0.01<P<0.05", "0.01<p<0.05", "0.01<P≤0.05", "0.01<P < 0.05", "0.01 < P < 0.05",
  "0.01 <P<0.05", "0.01 <P < 0.05", "0.01 <p≤0.05", "０.０１ <P<０.０５", "A <B<C",
  "0.01<P-value<0.05", "0.01<P", "A<B<C", "A < B < C", "A<B", "A<B且保留", "A<BC<D",
  "0<t<2", "0.05>P>0.01", "P < 0.05", "P<0.05", "0.01≤P<0.05", "0.01<P<0.05 and p>0.9",
]) test("scientific text keeps compact inequalities and their following context / " + expr, () => {
  const source = "The observed comparison was " + expr + " in both groups.";
  const text = "研究报告 " + expr + "，但不能据此推断有临床获益。";
  const encode = (value: string) => value.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const twice = (value: string) => encode(value).replaceAll("&", "&amp;");
  for (const value of [source, encode(source), encode(source).replaceAll("&lt;", "&#60;")]) {
    const parsed = scientificText('<p class="result">' + value + "</p><p>Keep the next paragraph.</p>");
    assert.equal(parsed, source + "\n\nKeep the next paragraph.");
    assert.equal(scientificText(parsed), parsed);
  }
  const { material } = fixture(source);
  for (const format of [(s: string) => s, encode, twice]) {
    const edited = validateAdminResearch({ claims: { results: { quote: format(source), text: format(text) } } }, material);
    const read = validateStoredResearch(edited.profile, edited.support, material);
    for (const result of [edited, read]) {
      assert.equal(result.profile.claims.results, text);
      assert.equal(result.support["claims.results"], source);
      assert.equal(publicResearch(result.profile, baselineResearch(material)).claims.results, text);
    }
  }
});

for (const [html, expected] of [
  ["A <b>bold</b> and 0.01 <p>Details.</p>", "A bold and 0.01\nDetails."],
  ["A<B>bold</B> and 0.01<p>Details.</p>", "Abold and 0.01\nDetails."],
  ['A<b title="hidden 0.01<P<0.05">bold</b>C', "AboldC"],
  ['0.01<p class="result">Normal.</p>', "0.01\nNormal."],
  ["A&lt;b&gt;bold&lt;/b&gt; and x&lt;sup&gt;2&lt;/sup&gt;", "Abold and x²"],
  ["0.01<<i>P</i><0.05. <b>Keep the caveat.</b>", "0.01<P<0.05. Keep the caveat."],
  ["A<B<C. <script>hidden</script><style>hidden</style><noscript>hidden</noscript>Keep the caveat.", "A<B<C. Keep the caveat."],
  ['A<b hidden title="secret 0.01<P<0.05">visible</b>C', "AvisibleC"],
  ['A<b hidden title="secret 0.01>P>0.05">visible</b>C', "AvisibleC"],
  ["A<b hidden>bold</b>C", "AboldC"],
  ["A<b class='main'>bold</b>C", "AboldC"],
  ["A<b lang=en>bold</b>C", "AboldC"],
  ["A<b title=ignored", "A"],
  ["A<b n=3hidden", "A"],
  ["A<a n=3.14hidden", "A"],
  ["A<i N=230_other", "A"],
  ["A<p x=3.hidden", "A"],
  ["A<q P=.05hidden", "A"],
  ["A<i class=ignored", "A"],
  ["A<p data-n=10", "A"],
  ["A<a href=ignored", "A"],
  ["A<q cite=ignored", "A"],
  ["A<b title=ignored n=10", "A"],
  ["A<i hidden random=ignored", "A"],
  ["A<b title='ignored'", "A"],
] as const) test("scientific text retains markup boundaries / " + html, () => {
  assert.equal(scientificText(html), expected);
  assert.equal(scientificText(expected), expected);
});

for (const expression of [
  '0.01<P when n="7".', "A<B<C when n='7'.", 'A <B with n="7" and x="2.5".',
  "0.01<P in both groups (P>0.05).", "A <B in both groups (P > 0.05).",
  "A<B<C but no effect (n=7, P>0.05).", "0.01<p for women, but p>0.05 elsewhere.",
  "0.01<P (P>0.01) and T>2.", "A<B and C>D.", "A<B but not C>D.",
  "0.01<P in both groups (adjusted P>0.05).", "0.01<P in both groups (corrected P>0.05).",
  'A <B when n="7" but not when n="8".', 'A <B when n="7" participants were followed.',
]) test("scientific text preserves the qualification after " + expression, () => {
  const quote = "The comparison was " + expression + " Only the first group was assessed.";
  const text = "研究报告 " + expression + " 仅评估第一组。";
  for (const source of [quote, quote.replaceAll("<", "&lt;").replaceAll(">", "&gt;"), quote.replaceAll("<", "&#60;").replaceAll(">", "&#62;")]) {
    const bodyText = "<p>" + source + "</p><p>Further work is needed.</p>";
    const plain = quote + "\n\nFurther work is needed.";
    assert.equal(scientificText(bodyText), plain);
    assert.equal(scientificText(plain), plain);
    const material = { title: "Source record", bibliography, bodyText };
    const input = { claims: { results: { quote: source, text } } };
    const extracted = validateResearchExtraction(input, material);
    const edited = validateAdminResearch(input, material);
    for (const result of [extracted, edited, validateStoredResearch(edited.profile, edited.support, material)]) {
      assert.equal(result.profile.claims.results, text);
      assert.equal(result.support["claims.results"], quote);
    }
  }
});

for (const [original, altered] of [
  ['when n="7".', 'when n="8".'],
  ["in both arms (P>0.05).", "in both arms (P>0.15)."],
  ["in both arms (P > 0.05).", "in both arms (P < 0.05)."],
]) test("a change in the qualification cannot be hidden by cleaning / " + original, () => {
  const quote = "The comparison was 0.01<P " + original + " Other endpoints were not assessed.";
  const { material } = fixture(quote);
  const text = "研究报告 0.01<P " + original + " 其余终点未评估。";
  for (const change of ["text", "quote", "both"]) {
    const input = { claims: { results: {
      quote: change === "text" ? quote : quote.replace(original, altered),
      text: change === "quote" ? text : text.replace(original, altered),
    } } };
    const result = validateResearchExtraction(input, material);
    assert.equal(result.profile.claims.results, null);
    assert.equal(result.support["claims.results"], undefined);
    assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布/);
  }
});

for (const [html, expected] of [
  ['A<b n="7">visible</b>', "Avisible"], ['A<b n="7"', "A"], ['A<i hidden n="7"', "A"],
  ['A<b title="in both groups (P>0.05)">visible</b>', "Avisible"],
  ["A<B in both groups (P>0.05). More.</B>", "A0.05). More."],
  ["A<b hidden P>0.05 and more", "A0.05 and more"],
  ['A<b data-n="7" title="hidden">0.05</b>', "A0.05"],
  ['A<b when n="7" class=hidden', "A"],
  ['A<b when n="7"hidden', "A"],
  ['A<b when n="7">0.05</b>', "A0.05"],
  ['A<b when n="7" title="X>0.05">visible</b>', "Avisible"],
]) test("qualification guard leaves attributes to the HTML parser / " + html, () => {
  assert.equal(scientificText(html), expected);
  assert.equal(scientificText(expected), expected);
});

test("long paragraphs and long inline elements keep their own closing tags", () => {
  const long = "Earlier measurements. ".repeat(64);
  const comparison = "0.01<P in both groups (P>0.05).";
  assert.equal(scientificText("<p>" + long + comparison + "</p>"), long + comparison);
  assert.equal(scientificText("A<b in both groups (P>0.05). " + long + "</b>"), ("A0.05). " + long).trim());
  assert.equal(scientificText("<p>" + comparison + " " + comparison + "</p>"), comparison + " " + comparison);
});

for (const attr of ['when n="7" hidden', 'when n="7" data-study-identifier', 'when n="7" aria-hidden',
  'when n="7" in data-study-identifier', 'when n="7" in aria-label', 'when n="7" in hidden',
  'when n="7"; hidden', 'when n="7", data-study-identifier', 'in hidden and P>0.05).',
  "in hidden P>0.05).", "in group_id P>0.05).", 'when n="7" other P>0.05).']) {
  test("a truncated single-letter tag cannot supply evidence / " + attr, () => {
    const quote = "The comparison was A<b " + attr;
    const material = { title: "Source record", bibliography, bodyText: quote };
    const input = { claims: { results: { quote, text: "研究报告 A<b " + attr } } };
    assert.equal(scientificText(quote), "The comparison was A" + (attr.includes(">") ? "0.05)." : ""));
    const extracted = validateResearchExtraction(input, material);
    assert.notEqual(extracted.support["claims.results"], quote);
    assert.notEqual(extracted.profile.claims.results, input.claims.results.text);
  });
}

const statCases = [
  "0.01<P value in the first arm (n=7), with no significant effect in controls (P>0.05).",
  "0.01<P in the first arm, with no significant effect in controls (P-value>0.05).",
  "0.01<P in the first arm (n=7), with no significant effect in controls (adjusted p-value > .05).",
  "0.01<P in the first arm (n=7), with no significant effect in controls (P value>0.05).",
  "0.01<P-value in the first arm (n=7), with no significant effect in controls (P>0.05).",
  "0.01<p-value in the first arm (n=7), with no significant effect in controls (corrected P-value > 0.05).",
  "0.01<P in the first arm (n=7), with no significant effect in controls (P‑value>0.05).",
];

for (const expr of statCases) test("verbatim P-value qualifications survive extraction, editing and reuse / " + expr, () => {
  const quote = "The comparison was " + expr + " Other endpoints were not assessed.";
  const text = "研究报告 " + expr + " 其他终点未评估。";
  const suffix = "Only the stated endpoint was measured.";
  const encoded = quote.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  for (const raw of [quote, quote.replace(">", "&gt;"), quote.replace(">", "&#62;"), encoded, encoded.replaceAll("&lt;", "&#60;").replaceAll("&gt;", "&#62;")]) {
    const bodyText = '<p class="result">' + raw + "</p><p>" + suffix + "</p>";
    const plain = quote + "\n\n" + suffix;
    assert.equal(scientificText(bodyText), plain);
    assert.equal(scientificText(plain), plain);
    const material = { title: "Source record", bibliography, bodyText };
    const input = { claims: { results: { quote: raw, text } } };
    const edited = validateAdminResearch(input, material);
    for (const result of [validateResearchExtraction(input, material), edited, validateStoredResearch(edited.profile, edited.support, material)]) {
      assert.equal(result.support["claims.results"], quote);
      assert.equal(result.profile.claims.results, text);
      assert.equal(publicResearch(result.profile, baselineResearch(material)).claims.results, text);
    }
  }
});

for (const expr of statCases) test("a changed arm, negation or sample size must fail the evidence check / " + expr, () => {
  const quote = "The comparison was " + expr + " Other endpoints were not assessed.";
  const { material } = fixture(quote);
  const text = "研究仅报告了该指标的组间比较。";
  const profile = { ...baselineResearch(material), claims: { results: text } };
  for (const changed of [quote.replace("first", "second"), quote.replace("no significant", "significant"), quote.replace("n=7", "n=8")]) {
    if (changed === quote) continue;
    const input = { claims: { results: { quote: changed, text } } };
    for (const result of [validateResearchExtraction(input, material), validateStoredResearch(profile, { "claims.results": changed }, material)]) {
      assert.equal(result.profile.claims.results, null);
      assert.equal(result.support["claims.results"], undefined);
      assert.equal(result.rejections["claims.results"], "quote-not-in-material");
    }
    assert.throws(() => validateAdminResearch(input, material), /来源依据不足，无法发布/);
  }
});

for (const [html, expected] of [
  ["0.01<p in controls (P-value>0.05). More.</p>", "0.01\n0.05). More."],
  ["0.01<p-value hidden>0.05</p-value>", "0.010.05"],
  ['0.01<p-value.note title="internal">visible</p-value.note>', "0.01visible"],
  ['0.01<p-value:note data-n="7">visible</p-value:note>', "0.01visible"],
  ["0.01<p-value in controls (P&gt;0.05 hidden", "0.01"],
  ["0.01<P-value in controls (P&gt;0.05).", "0.01<P-value in controls (P>0.05)."],
  ["0.01<p-value in n=7", "0.01"],
  ["0.01<p-value in controls (P>0.05suffix", "0.010.05suffix"],
  ["0.01<p-value hidden", "0.01"],
  ["0.01<p value in controls (P>0.05). More.</p>", "0.01\n0.05). More."],
  ["0.01<P value in both arms.", "0.01<P value in both arms."],
  ["A<b in controls (P-value>0.05).", "A0.05)."],
  ["A<p-value in controls (P>0.05).", "A0.05)."],
  ["0.01<p-value in controls (P>x).", "0.01x)."],
  ["0.01<p-value in controls (P>0.05). More.</p-value>", "0.010.05). More."],
  ["0.01<p-value in controls with n=7", "0.01"],
  ['0.01<p-value in controls title="other (P>0.05)">visible</p-value>', "0.01visible"],
  ["0.01<p in controls data-n=7 (P-value>0.05)", "0.01\n0.05)"],
  ["0.01<p in controls (other-value>0.05)", "0.01\n0.05)"],
  ["0.01<p in controls (P-value>visible", "0.01\nvisible"],
]) test("P-value protection does not turn genuine tags into evidence / " + html, () => {
  assert.equal(scientificText(html), expected);
  assert.equal(scientificText(expected), expected);
});

test("Europe PMC preserves comparison context before the claim is checked", async () => {
  const { jsonListCandidates } = await import("@aihot/backend/sources/json-list");
  const source = {
    id: "pmc-test", name: "PMC", kind: "json_list", tier: "T1_5", participation_mode: "editorial",
    first_party: false, interval_minutes: 180, enabled: true, cursor: null, fail_count: 0,
    config: {
      url: "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=drug",
      itemsPath: "resultList.result", titlePaths: ["title"], urlTemplate: "https://europepmc.org/article/{source}/{id}",
      summaryPaths: ["abstractText"], summaryIsBody: true, publishedAtPath: "firstPublicationDate",
    },
  } as const;
  for (const expr of statCases) {
    const quote = "The comparison was " + expr + " Only this endpoint was assessed.";
    const suffix = "Other outcomes were not measured.";
    const paper = { title: "Test record", source: "MED", id: "100", abstractText: "<p>" + quote + "</p><p>" + suffix + "</p>" };
    const [row] = jsonListCandidates(source, { resultList: { result: [paper] } });
    assert.equal(row!.bodyText, quote + "\n\n" + suffix);
    assert.equal(row!.excerpt, quote + " " + suffix);
    const input = { claims: { results: { quote: quote.replace("no significant", "significant"), text: "研究报告了组间比较。" } } };
    assert.equal(validateResearchExtraction(input, row!).rejections["claims.results"], "quote-not-in-material");
  }
});

for (const expr of [
  "0.01<P‑value<0.05", "0.01<P‐value&#60;0.05", "0.01<P value<0.05",
  "0.01<P-value in the first arm (n=7), with no significant effect in controls (P≥0.05).",
  "0.01<P-value in the first arm (n=7), with no significant effect in controls (P>=0.05).",
  "0.01<P-value in the first arm (n=7), with no significant effect in controls (P&gt;0.05). Another arm had P>0.10.",
]) test("statistics: retain bounds and the rest of the result / " + expr, () => {
  const expected = "The estimate was " + expr.replace("&#60;", "<").replace("&gt;", ">") + "\n\nNo follow-up.";
  assert.equal(scientificText("<p>The estimate was " + expr + "</p><p>No follow-up.</p>"), expected);
  assert.equal(scientificText(expected), expected);
});

for (const [source, changed, equivalent] of [
  ["0.01<P-value<0.05", "0.01≤P-value<0.05", "0.01<P<0.05"],
  ["0.01<P", "0.01>P", "0.01<P value"],
  ["P-value>0.05", "P-value=0.05", "P 值>0.05"],
  ["P value>0.05", "P值=0.05", "P-value>0.05"],
  ["P≥0.05", "P‑value=0.05", "P value>=0.05"],
] as const) test("statistics: require the recorded direction / " + source, () => {
  const quote = "The comparison for this endpoint was " + source + ".";
  const { material } = fixture(quote);
  const claim = (value: string) => ({ claims: { results: { quote, text: "研究报告 " + value + "。" } } });
  const bad = claim(changed);
  assert.equal(validateResearchExtraction(bad, material).rejections["claims.results"], "comparison-not-in-quote");
  assert.throws(() => validateAdminResearch(bad, material));
  const stored = { ...baselineResearch(material), claims: { results: bad.claims.results.text } };
  assert.equal(validateStoredResearch(stored, { "claims.results": quote }, material).profile.claims.results, null);
  const good = claim(equivalent);
  assert.equal(validateAdminResearch(good, material).profile.claims.results, good.claims.results.text);
});


for (const [html, expected] of [
  ["0.01<p-value &#60;0.05 hidden>visible</p-value>", "0.01visible"],
  ['0.01<p-value ≥0.05 title="internal">visible</p-value>', "0.01visible"],
  ["0.01<P-value<=0.05 in the first arm.", "0.01<P-value<=0.05 in the first arm."],
  ["0.01<P-value.", "0.01<P-value."],
  ["0.01<P-value ≤0.05", "0.01<P-value ≤0.05"],
  ['0.01<p value="7" hidden>visible</p>', "0.01\nvisible"],
  ["0.01<p value=7 data-n=9>visible</p>", "0.01\nvisible"],
  ["0.01<p value&#60;0.05 hidden>visible</p>", "0.01\nvisible"],
  ['A<span &#60; title="internal">visible</span>', "Avisible"],
  ["0.01<p-value in both arms (P&gt;=0.05 hidden>visible</p-value>", "0.01visible"],
  ["0.01<p-value in both arms (P≥0.05 hidden>visible</p-value>", "0.01visible"],
  ["0.01<P-value in both arms (P&gt;=0.05).", "0.01<P-value in both arms (P>=0.05)."],
  ["0.01<P-value in both arms (P&#62;=0.05).", "0.01<P-value in both arms (P>=0.05)."],
  ["0.01<P‑value&#x3c;0.05", "0.01<P‑value<0.05"],
] as const) test("statistics: distinguish comparisons from HTML / " + html, () => {
  assert.equal(scientificText(html), expected);
  assert.equal(scientificText(expected), expected);
});

for (const [source, claim, accepted] of [
  ["0.05>P-gp", "P<0.05", false],
  ["P<0.01", "0.01<P-value", false], ["P>0.01", "0.01<P-value", true],
  ["T>0.05", "P>0.05", false], ["0.05<T", "0.05<P", false],
  ["0.01<P", "P>0.01", true], ["P<0.05", "0.05>P", true],
  ["0.05≥P", "P≤0.05", true], ["P=0.05", "0.05=P", true],
  ["0.01<P≤0.05", "0.05≥P>0.01", true],
  ["0.01<P≤0.05", "0.05>P>0.01", false],
  ["0.01<P<0.05 and 0.02<P<0.07", "0.07>P>0.01", false],
] as const) test("statistics: bind comparisons to P / " + source + " vs " + claim, () => {
  const quote = "The comparison for this endpoint was " + source + ".";
  const { material } = fixture(quote);
  const input = { claims: { results: { quote, text: "报告的比较为 " + claim + "。" } } };
  const result = validateResearchExtraction(input, material);
  if (accepted) assert.equal(result.profile.claims.results, input.claims.results.text);
  else assert.equal(result.rejections["claims.results"], "comparison-not-in-quote");
});


for (const [input, expected] of [
  ["0.01<P-value in controls (<i>P</i>>0.05).", "0.01<P-value in controls (P>0.05)."],
  ["0.01<P-value in controls (<em>p</em>&gt;0.05).", "0.01<P-value in controls (p>0.05)."],
  ["0.01<P-value ≤0.05 in arm A (n=7).", "0.01<P-value ≤0.05 in arm A (n=7)."],
  ["0.01<P-value &lt;=0.05 in arm A (n=7).", "0.01<P-value <=0.05 in arm A (n=7)."],
  ["0.01<p-value ≥0.05 n=7", "0.01"],
] as const) test("statistics: keep formatted evidence apart from unfinished markup / " + input, () => {
  assert.equal(scientificText(input), expected);
  assert.equal(scientificText(expected), expected);
});

for (const [label, quote, source, accepted] of [
  ["full Greek prefix", "The assay showed αP<0.05", "The assay showed αP<0.05.", false],
  ["full Greek prefix and hyphen", "The assay showed β-P<0.05", "The assay showed β-P<0.05.", false],
  ["full Greek suffix", "The assay showed 0.05>Pα", "The assay showed 0.05>Pα.", false],
  ["protein suffix", "The comparison was 0.05>P", "The comparison was 0.05>P-gp in the sample.", false],
  ["joined suffix", "The comparison was 0.05>P", "The comparison was 0.05>Protein content.", false],
  ["prefix", "P<0.05 in the assay", "CRP<0.05 in the assay.", false],
  ["full value name", "The comparison was 0.05>P-value", "The comparison was 0.05>P-value.", true],
  ["real boundary", "P<0.05 in the assay", "Trial: P<0.05 in the assay.", true],
  ["later complete hit", "The comparison was 0.05>P", "The comparison was 0.05>P-gp. The comparison was 0.05>P.", true],
  ["separate occurrences", "P<0.05 or 0.05>P", "CRP<0.05 or 0.05>Protein. AP<0.05 or 0.05>P-gp.", false],
  ["clipped interval", "The comparison was 0.05>P", "The comparison was 0.05>P2 in this analysis.", false],
] as const) test("statistics: P requires its original token boundary / " + label, () => {
  const { material } = fixture(source);
  const text = "统计结果为 P<0.05。";
  const result = validateResearchExtraction({ claims: { results: { text, quote } } }, material);
  if (accepted) assert.equal(result.profile.claims.results, text);
  else {
    assert.equal(result.profile.claims.results, null);
    assert.equal(result.rejections["claims.results"], "comparison-not-in-quote");
    assert.equal(result.support["claims.results"], undefined);
  }
});

test("statistics: both P bounds must belong to the same occurrence of the excerpt", () => {
  const quote = "P<0.05 and 0.01<P";
  const { material } = fixture("CRP<0.05 and 0.01<P. P<0.05 and 0.01>P-gp. P<0.05 and 0.01<P-gp.");
  const text = "两次比较分别为 P<0.05 和 P>0.01。";
  const result = validateResearchExtraction({ claims: { results: { text, quote } } }, material);
  assert.equal(result.rejections["claims.results"], "comparison-not-in-quote");
});

// Synthetic values only. Exercise all three paths, including revalidation of old fields.
for (const [label, source, text, accepted, excerpt] of [
  ["invented band and lower bound", "Accuracy was 60 to 70 percent.", "准确率为60%以上至70%中段。", false],
  ["invented lower bound", "Accuracy was 70 percent.", "准确率为70%以上。", false],
  ["invented upper bound", "Accuracy was 70%.", "准确率不超过70%。", false],
  ["drop minimum", "Accuracy was at least 70%.", "准确率为70%。", false],
  ["drop maximum", "Accuracy was at most 70%.", "准确率为70%。", false],
  ["strict to inclusive", "Accuracy was over 70%.", "准确率至少为70%。", false],
  ["inclusive to strict", "Accuracy was no less than 70%.", "准确率超过70%。", false],
  ["reverse strict", "Accuracy was less than 70%.", "准确率大于70%。", false],
  ["exact from rounded", "Accuracy was approximately 70%.", "准确率为70%。", false],
  ["drop near", "Accuracy was nearly 70%.", "准确率为70%。", false],
  ["wrong bound on points", "The gain was more than 7 percentage points.", "提高了至多7个百分点。", false],
  ["clipped prefix", "At least 70% of the entries matched.", "有70%的条目匹配。", false, "70% of the entries matched."],
  ["clipped suffix", "样本中匹配的比例为70%以上。", "匹配的比例为70%。", false, "样本中匹配的比例为70%"],
  ["clipped but guessed bound", "At least 70% of the entries matched.", "至少70%的条目匹配。", false, "70% of the entries matched."],
  ["two clipped occurrences", "At least 60.0% and 70.0%. The rates were 60.0% and 70.0% or higher.", "两项分别为60.0%和70.0%。", false, "60.0% and 70.0%"],
  ["two rates are not a range", "Accuracy was 60%, with coverage above 70%.", "准确率为60%至70%。", false],
  ["do not fabricate band boundaries", "The accuracy was in the high-60s to mid-70s percent.", "准确率为60%以上至70%中段。", false],
  ["do not invent exact endpoints", "The accuracy was in the high-60s to mid-70s percent.", "准确率为68%至75%。", false],
  ["inclusive minimum", "Accuracy was at least 70%.", "准确率为70%以上。", true],
  ["inclusive maximum", "Accuracy was no more than 70%.", "准确率不超过70%。", true],
  ["strict lower", "Accuracy was greater than 70 percent.", "准确率高于70%。", true],
  ["strict upper", "Accuracy was under 70%.", "准确率低于70%。", true],
  ["rough estimate", "Accuracy was about 70%.", "准确率约为70%。", true],
  ["approximate suffix", "Accuracy was around 70 percent.", "准确率为70%左右。", true],
  ["percent prefix", "Accuracy was at least 70%.", "准确率至少百分之70。", true],
  ["strict points", "The gain was more than 7 percentage points.", "增幅超过7个百分点。", true],
  ["plain shared range", "Accuracy was 60 to 70 percent.", "准确率为60%至70%。", true],
  ["plain explicit range", "Accuracy was 60% to 70%.", "准确率为60%～70%。", true],
  ["unrelated adjective", "A high accuracy of 70% was recorded.", "以上结果显示，准确率为70%，以下为分组结果。", true],
  ["unrelated date", "Mid-year accuracy was 70%.", "年中准确率为70%。", true],
  ["confidence interval", "The 95% confidence interval was reported.", "报告了95%置信区间。", true],
  ["qualitative wording", "The accuracy was in the high-60s to mid-70s percent.", "文中以概略区间描述准确率。", true],
  ["reversed no greater", "Accuracy was no greater than 70%.", "准确率高于70%。", false],
  ["preserve no greater", "Accuracy was no greater than 70%.", "准确率不大于70%。", true],
  ["clip negation", "Accuracy was no greater than 70%.", "准确率超过70%。", false, "greater than 70%."],
  ["no strict below", "Accuracy was not under 70%.", "准确率不低于70%。", true],
  ["negative Chinese", "研究中观测的准确率未超过70%。", "准确率超过70%。", false],
  ["negated Chinese", "研究中观测的准确率不小于70%。", "准确率至少70%。", true],
  ["borrowed qualifier", "Accuracy was 60% to 70%. Coverage was about 60%.", "准确率约60%至70%。", false],
  ["borrowed exact", "Accuracy was about 60% to 70%. Coverage was 60%.", "准确率为60%至70%。", false],
  ["preserved approximate range", "Accuracy was about 60 to 70 percent.", "准确率约60%至70%。", true],
  ["full width operator", "Accuracy was ＞７０％.", "准确率为70%。", false],
  ["suffix plus", "The reported accuracy was 70%+.", "准确率为70%。", false],
  ["explicit left endpoint", "Accuracy was 60% to 70%.", "准确率为60%。", false],
  ["range end excerpt", "Accuracy varied between scores, from 60% to 70% on these entries.", "准确率为70%。", false, "70% on these entries."],
  ["shared range end", "Accuracy was 60 to 70 percent.", "准确率为70%。", false],
  ["cant erase strictness with approx", "Accuracy was over approximately 70%.", "准确率约70%。", false],
  ["negated minimum", "Accuracy was not at least 70%.", "准确率至少70%。", false],
  ["drop suffix word", "Accuracy reached 70% or more.", "准确率为70%。", false],
  ["correct upper suffix", "Accuracy was 70% or less.", "准确率为70%以下。", true],
  ["range separated", "Coverage ranged from 60% to 70%, and accuracy was 70%.", "准确率为70%。", true],
  ["at least not at most", "At least 70% agreed.", "至多70%同意。", false],
  ["preserve strict mathematical form", "Accuracy was >70%.", "准确率超过70%。", true],
  ["one complete occurrence", "At least 60.0% and 70.0% responded. The measured rates were 60.0% and 70.0%.", "比例分别为60.0%和70.0%。", true,"60.0% and 70.0%"],
  ["negative approximate", "Accuracy was under 70% in a subgroup.", "准确率不到70%。", true],
  ["unchanged shared Chinese", "本次报告的准确率为百分之60至70。", "准确率为60%至70%。", true],
  ["English negation not above", "Accuracy was not above 70%.", "准确率不超过70%。", true],
  ["separate sentence", "The rate was roughly estimated. Accuracy was 70%.", "准确率为70%。", true],
  ["cannot imply a bound from a band", "The estimate was in the high 60 percent band.", "估计结果在60%以上。", false],
  ["same inclusive words", "Accuracy was no less than 70%.", "准确率不低于70%。", true],
  ["keep bands qualitative", "The accuracy was in the high-60s to mid-70s percent.", "准确率为60%至70%。", false],
  ["adjacent upper without punctuation", "The survey reported 70% accuracy.", "准确率70%或以下。", false],
  ["range with two modifiers", "The range was about 60% to approximately 70%.", "范围约60%至约70%。", true],
  ["drop second modifier", "The range was 60% to approximately 70%.", "范围60%至70%。", false],
  ["exact estimate first", "Accuracy was 70%, above the earlier value.", "准确率为70%。", true],
  ["no sign on repeated percentage", "Accuracy was below 70%. It exceeded the target.", "准确率为70%。", false],
  ["comparative words elsewhere", "A high accuracy of 70% was observed.", "准确率为70%。", true],
  ["empty space before suffix", "The survey reported 70% accuracy.", "准确率70% 以上。", false],
  ["full-width hyphen point", "The reported range was 60%－70%.", "准确率为70%。", false],
  ["full-width hyphen range", "The reported range was 60%－70%.", "准确率为60%至70%。", true],
  ["minus point", "The reported range was 60%−70%.", "准确率为70%。", false],
  ["minus range", "The reported range was 60%−70%.", "准确率为60%至70%。", true],
  ["hyphen point", "The reported range was 60%‐70%.", "准确率为70%。", false],
  ["hyphen range", "The reported range was 60%‐70%.", "准确率为60%至70%。", true],
  ["nonbreaking point", "The reported range was 60%‑70%.", "准确率为70%。", false],
  ["nonbreaking range", "The reported range was 60%‑70%.", "准确率为60%至70%。", true],
] as const) test("percentage qualifiers / " + label, () => {
  const { material } = fixture(source);
  const quote = excerpt ?? source;
  assert.ok(quote.trim().length >= 12 && source.includes(quote));
  const input = { claims: { results: { text, quote } } };
  const stored = { ...baselineResearch(material), claims: { results: text } };
  for (const check of [
    validateResearchExtraction(input, material),
    validateStoredResearch(stored, { "claims.results": quote }, material),
  ]) {
    assert.equal(check.profile.claims.results, accepted ? text : null);
    if (accepted) assert.ok(check.support["claims.results"]);
    else {
      assert.ok(["percentage-not-in-quote", "numbers-not-in-quote", "comparison-not-in-quote"].includes(check.rejections["claims.results"]!));
      assert.equal(check.support["claims.results"], undefined);
    }
  }
  if (accepted) assert.equal(validateAdminResearch(input, material).profile.claims.results, text);
  else assert.throws(() => validateAdminResearch(input, material), { statusCode: 400 });
});

test("review: unsupported percentage endpoint blocks readiness but retains the object", () => {
  const quote = "The review reports accuracy from the high-60s to the mid-70s percent.";
  const material = { ...fixture(quote).material, bibliography: normalizeBibliography({ publicationTypes: ["Review"] }) };
  const object = { text: "综述讨论准确率。", quote };
  const input = (text: string) => ({ claims: { object, results: { text, quote } } });
  const bad = input("综述给出的准确率从60%以上到70%中段。");
  const good = input("综述以概略区间描述准确率。");
  const checked = validateResearchExtraction(bad, material);
  assert.equal(checked.profile.documentType, "review");
  assert.equal(checked.profile.claims.object, object.text);
  assert.equal(checked.profile.claims.results, null);
  assert.equal(checked.profile.status, "pending");
  assert.throws(() => validateAdminResearch(bad, material), { statusCode: 400 });
  const edited = validateAdminResearch(good, material);
  assert.equal(edited.profile.status, "ready");
  const old = { ...edited.profile, claims: { ...edited.profile.claims, results: bad.claims.results.text } };
  const reread = validateStoredResearch(old, edited.support, material);
  assert.equal(reread.profile.status, "pending");
  assert.equal(reread.profile.claims.results, null);
  assert.equal(reread.support["claims.results"], undefined);
  assert.equal(reread.profile.claims.object, object.text);
});
