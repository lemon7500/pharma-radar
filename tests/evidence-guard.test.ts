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
