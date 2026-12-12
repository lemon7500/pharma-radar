import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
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
