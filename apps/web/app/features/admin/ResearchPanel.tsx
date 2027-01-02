import { useCallback, useRef, useState } from "react";
import { useRevalidator } from "react-router";
import type { Bibliography, ResearchProfile } from "@aihot/contracts/research";
import { FACET_GROUPS, researchBasisLabel, RESEARCH_CLAIMS } from "@aihot/contracts/research";
import { useAdminAction } from "./action";
import { needsResearchRefresh, confirmsResearchSave, hasMaterialEdits, MATERIAL_LIMIT, SUMMARY_LIMIT, researchSubmission, summaryReviewMode, SummaryReviewError, type ResearchDraft, type SummaryChoice } from "./research-edit";
import { Badge, Button, Card, Field, Input, Json, ReasonDialog, Textarea } from "./ui";
type Row = Record<string,any>;
const emptyBibliography:Bibliography = {doi:null,pmid:null,authors:[],journal:null,publishedDate:null,publicationTypes:[],isPreprint:null};
function paired(profile:ResearchProfile|null, support:Record<string,string>) {
  if (!profile) return {areas:[],foci:[],evidenceStages:[],documentType:null,origin:null,clinicalPhase:null,claims:Object.fromEntries(RESEARCH_CLAIMS.map(c => [c.key,null]))};
  const entry = (key:string,value:string|null) => value && support[key] ? {value,quote:support[key]} : null;
  return {
    areas:profile.areas.map(v => entry(`areas.${v}`,v)).filter(Boolean), foci:profile.foci.map(v => entry(`foci.${v}`,v)).filter(Boolean),
    evidenceStages:profile.evidenceStages.map(v => entry(`evidenceStages.${v}`,v)).filter(Boolean),
    documentType:entry("documentType",profile.documentType), origin:entry("origin",profile.origin),clinicalPhase:entry("clinicalPhase",profile.clinicalPhase),
    claims:Object.fromEntries(RESEARCH_CLAIMS.map(c => [c.key, profile.claims[c.key] && support[`claims.${c.key}`] ? {text:profile.claims[c.key],quote:support[`claims.${c.key}`]} : null])),
  };
}
export function AdminResearchPanel({ article,publication,override,base }: {article:Row;publication:Row|null;override:Row|null;base:string}) {
  const profile:ResearchProfile|null = publication?.research || article.research_profile || null;
  const support = override?.fields?.researchSupport || article.research_support || {};
  const {run,pending} = useAdminAction(); const [open,setOpen] = useState(false); const [retry,setRetry] = useState(false);
  // ReasonDialog resets the audit reason and moves focus when its close handler changes.
  // The write acknowledgement may arrive before the loader sees the new override.
  const revalidator = useRevalidator();
  const [savedFrom, setSavedFrom] = useState<number | null>(null);
  const needsRefresh = needsResearchRefresh(savedFrom, override?.version);
  const saving = useRef(false);
  const [isSaving, setSaving] = useState(false);
  const edited = useRef(false);
  const closeEdit = useCallback(() => {
    if (saving.current) return;
    if (edited.current && !window.confirm("关闭后将丢弃本次编辑。确定放弃吗？")) return;
    edited.current = false;
    setOpen(false);
  }, []);
  const [initial,setInitial] = useState<(ResearchDraft & {version:number; summary:string; publishedSummary:string}) | null>(null);
  const [choice,setChoice] = useState<SummaryChoice>("");
  const [replacement,setReplacement] = useState("");
  const resetReview = () => {setChoice("");setError("");};
  const [metadata,setMetadata] = useState<Bibliography>(emptyBibliography);
  const [structure,setStructure] = useState(""); const [error,setError] = useState("");
  const [useMaterial,setUseMaterial] = useState(false);
  const [materialKind,setMaterialKind] = useState<"fulltext"|"abstract-supplement"|"publisher-summary">("abstract-supplement");
  const [materialText,setMaterialText] = useState(""); const [materialSources,setMaterialSources] = useState("[]");
  const edit = () => {
    if (open || saving.current || needsRefresh) return;
    const metadata:Bibliography = { ...emptyBibliography, ...(profile?.bibliography ?? article.bibliography), ...override?.fields?.researchBibliography };
    const structure = JSON.stringify(paired(profile,support),null,2);
    const material = override?.fields?.researchMaterial;
    const sources = JSON.stringify(material?.sources || [],null,2);
    const summary = typeof override?.fields?.summary === "string" ? override.fields.summary.trim() : "";
    setChoice("");setReplacement(summary);
    setInitial({metadata,structure,summary,publishedSummary:publication?.summary ?? "",version:override?.version ?? 0,material:material ? {kind:material.kind,text:material.text,sources} : null});
    setMetadata(metadata);setStructure(structure);
    setUseMaterial(!!material);setMaterialKind(material?.kind || "abstract-supplement");setMaterialText(material?.text || "");setMaterialSources(sources);
    setError("");setOpen(true);
  };
  const toggleMaterial = (enabled: boolean) => {
    if (!initial || saving.current) return;
    const original = initial.material;
    if (!enabled && hasMaterialEdits(original, {kind:materialKind, text:materialText, sources:materialSources})) {
      if (!window.confirm("放弃这次编辑的补核材料和来源链接？取消后可继续编辑。")) return;
      setMaterialKind(original?.kind ?? "abstract-supplement");
      setMaterialText(original?.text ?? "");
      setMaterialSources(original?.sources ?? "[]");
    }
    resetReview();
    setUseMaterial(enabled);
  };
  const draft:ResearchDraft = {metadata,structure,material:useMaterial ? {kind:materialKind,text:materialText,sources:materialSources} : null};
  const review = open && initial ? summaryReviewMode(initial,draft,initial.summary) : "none";
  const summaryLength = replacement.trim().length;
  const overSummary = review === "review" && choice === "replace" && summaryLength > SUMMARY_LIMIT;
  const overMaterial = useMaterial && materialText.length > MATERIAL_LIMIT;
  const hasDraft = !!initial?.summary && replacement.trim() !== initial.summary;
  return <div className="mb-5"><Card title="文献与研究结构" right={<div className="flex gap-2"><Button size="sm" onClick={edit} disabled={needsRefresh}>修正文献与导读</Button><Button size="sm" onClick={() => setRetry(true)}>重试研究整理</Button></div>}>
    <div className="mb-3 flex flex-wrap gap-2"><Badge>{profile ? researchBasisLabel(profile) : "待整理"}</Badge><Badge>{profile?.status === "ready" ? "导读已整理" : profile?.status === "insufficient" ? "材料不足，暂停深入导读" : "研究结构待整理"}</Badge>{article.research_retry_at && <Badge tone="warn">等待重试</Badge>}{article.canonical_article_id && <Badge>重复 DOI · 保留旧入口</Badge>}</div>
    {needsRefresh && <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
      <p role="status">{revalidator.state === "loading"
        ? "修改已保存，正在读取最新版本。"
        : "修改已保存，当前仍显示旧资料。请重新读取后再编辑。"}</p>
      <Button size="sm" disabled={revalidator.state === "loading"} onClick={() => void revalidator.revalidate()}>重新读取</Button>
    </div>}
    <p className="mb-3 text-[12px] text-ink-3">处理版本：{article.research_processing_version || "旧版本"} · 材料指纹：{article.research_material_fingerprint?.slice(0,12) || "待记录"}</p><Json value={article.research_validation} label="字段拒收原因（仅后台）" /><Json value={profile} label="公开研究结构" /><Json value={support} label="来源依据（仅后台）" />
    <details className="mt-3 text-[12px]"><summary className="cursor-pointer py-2 text-accent">查看已获取材料</summary><pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-control bg-bg-sunk p-3 leading-relaxed">{article.title}{"\n\n"}{article.research_material || "没有获取摘要或正文"}</pre></details>
    {override?.fields?.researchMaterial && <details className="mt-3 text-[12px]"><summary className="cursor-pointer py-2 text-accent">查看人工补核材料（仅后台）</summary><pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-control bg-bg-sunk p-3 leading-relaxed">{override.fields.researchMaterial.text}</pre></details>}
    <p className="mt-3 text-[12px] leading-relaxed text-ink-3">元数据请核对来源原文；研究阶段与结论必须附已获取材料中的逐字片段。人工修正记录原因、版本和来源依据，重新评估不会覆盖。</p>
  </Card>
  {/* Include the audit reason without changing the dialog's stable close callback. */}
  <div onChangeCapture={() => { edited.current = true; }}>
  <ReasonDialog open={open} title="修正文献与研究导读" description="请保留研究结构的字段名。使用 value／quote 或 text／quote 配对，quote 必须出自已获取材料或本次补核材料。没有依据的单项填 null，列表填 []。" confirmLabel="验证并发布" busy={isSaving} reasonReadOnly={isSaving} confirmDisabled={overMaterial || overSummary} onClose={closeEdit} onSubmit={async reason => {
    if (!initial || pending || saving.current) return false;
    let submission;
    try {
      submission = researchSubmission(initial,draft,initial.summary,choice,replacement,article.research_material ?? "");
    } catch (e) {
      setError(e instanceof SummaryReviewError ? e.message : "请检查研究结构与来源链接的 JSON 格式，保留全部字段名并核对引用配对。");
      return false;
    }
    if (!Object.keys(submission.fields).length) {setError("没有检测到修改。请修改后再发布，或取消返回。");return false;}
    setError("");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    saving.current = true;
    setSaving(true);
    try {
      let conflict = false;
      const saved = await run("POST", base + "/override", { ...submission, version: initial.version, reason }, {
        label:"research-edit", signal:controller.signal, success:"修改已保存，已更新发布状态",
        accept:result => !controller.signal.aborted && confirmsResearchSave(result, article.id),
        onConflict:() => { conflict = true; },
      });
      if (saved !== null) {
        setSavedFrom(initial.version);
        edited.current = false;
        return true;
      }
      // Keep the API validation toast, including the fields that need new evidence.
      setError(conflict
        ? "保存冲突。请先保留草稿，再核对最新版本。"
        : "未能确认保存结果。草稿仍在，请在另一窗口核对最新记录后再决定是否重试。");
      return false;
    } finally {
      clearTimeout(timer);
      saving.current = false;
      setSaving(false);
    }
  }}>
    <p className="text-[13px] leading-relaxed text-ink-2">草稿仅保留在当前页面。刷新、退出或登录过期后，未保存的修改将丢失。</p>
    <fieldset disabled={isSaving} aria-busy={isSaving} className="min-w-0 space-y-3">
    <p className="text-[12px] leading-relaxed text-ink-3">只改书目时，系统会重新核验导读，自动生成的内容仍可更新。请以出版方的发表记录为准，留意录用日和入库日的区别。</p>
    <Field label="DOI"><Input value={metadata.doi || ""} onChange={e => setMetadata({...metadata,doi:e.target.value.trim().toLowerCase() || null})} /></Field>
    <Field label="PMID"><Input value={metadata.pmid || ""} onChange={e => setMetadata({...metadata,pmid:e.target.value.trim() || null})} /></Field>
    <Field label="作者（每行一位，保持来源顺序）"><Textarea rows={3} value={metadata.authors.join("\n")} onChange={e => setMetadata({...metadata,authors:e.target.value.split("\n")})} /></Field>
    <Field label="期刊"><Input value={metadata.journal || ""} onChange={e => setMetadata({...metadata,journal:e.target.value || null})} /></Field>
    <Field label="发表日期"><Input type="date" value={metadata.publishedDate || ""} onChange={e => setMetadata({...metadata,publishedDate:e.target.value || null})} /></Field>
    <label className="my-3 flex min-h-11 items-center gap-2 text-[13px]"><input type="checkbox" checked={useMaterial} onChange={e => toggleMaterial(e.target.checked)} />使用人工补核材料验证研究字段</label>
    {useMaterial && <div className="space-y-3 rounded-control border border-line p-3">
      <Field label="已核对范围"><select className="min-h-11 w-full rounded-control bg-bg-sunk p-2" value={materialKind} onChange={e => {resetReview();setMaterialKind(e.target.value as typeof materialKind)}}><option value="abstract-supplement">摘要与补充材料（未核对正文）</option><option value="publisher-summary">出版商报道与监管材料</option><option value="fulltext">原文全文</option></select></Field>
      <p className="text-[12px] leading-relaxed text-ink-3">粘贴实际核对的来源文本，保留图号和上下文；摘要与补充材料应一起保存。出版商报道与监管材料不代表已核对临床论文全文。图片图注须按原文转录。材料文本与引用片段仅保存在后台，公开页面只显示材料范围和来源链接。</p>
      <p className="text-[12px] leading-relaxed text-ink-3">新增或更换材料内容会撤回旧概要、推荐理由与精选状态；研究结构验证通过后，先展示结构化概要，再复核并重新设置推荐。</p>
      <Field label="补核材料文本" hint={"最多 " + MATERIAL_LIMIT + " 字符，包含首尾空白。"}>
        <Textarea rows={8} aria-invalid={overMaterial} value={materialText} onChange={e => {resetReview();setMaterialText(e.target.value)}} />
      </Field>
      {overMaterial && <p role="alert" className="text-hot">补核材料超出 {materialText.length - MATERIAL_LIMIT} 个字符。已保留全文，请精简后再发布。</p>}
      <Field label="公开来源链接 JSON（每条包含 label 和 url）"><Textarea rows={5} className="font-mono text-[12px]" value={materialSources} onChange={e => setMaterialSources(e.target.value)} placeholder={'[{"label":"出版商摘要","url":"https://example.org/article"}]'} /></Field>
    </div>}
    {!useMaterial && override?.fields?.researchMaterial && <p className="text-[12px] text-hot">保存将移除补核材料，并按原始采集材料重新验证；请同时移除已失去依据的研究字段。</p>}
    <div className="rounded-control bg-bg-sunk p-3 text-[11px] leading-relaxed text-ink-3">{FACET_GROUPS.map(g => <p key={g.param}>{g.label}：{g.values.map(v => `${v.key}（${v.label}）`).join("；")}</p>)}<p>研究字段：areas、foci、documentType、evidenceStages、origin、clinicalPhase；claims 包含 object、question、methods、results、limitations。</p></div>
    <Field label="研究结构与来源依据 JSON"><Textarea rows={14} className="font-mono text-[12px]" value={structure} onChange={e => {resetReview();setStructure(e.target.value)}} /></Field>
    {initial?.publishedSummary && initial.publishedSummary !== initial.summary && <div className="min-w-0 rounded-control bg-bg-sunk p-3 text-[13px]">
      <p className="font-medium">当前公开概要</p>
      <p className="whitespace-pre-wrap break-words">{initial.publishedSummary}</p>
      {!initial.summary && <p className="mt-1 text-[12px] text-ink-3">系统会根据材料和研究结构更新概要。发布后请核对实际显示的内容。</p>}
    </div>}
    {initial?.summary && (review!=="none" || hasDraft) && <fieldset className="min-w-0 space-y-2 rounded-control border border-line p-3 text-[13px]">
      <legend className="px-1 font-medium">复核人工概要</legend>
      <p className="whitespace-pre-wrap break-words">{initial.summary}</p>
      {review!=="none" && <>
      <p className="text-[12px] leading-relaxed text-ink-3">{review==="withdraw" ? "材料已改变，请先撤销人工概要。发布后可重新核对并撰写。" : "人工概要优先显示。请与研究要点和原文逐项核对，避免读者看到相互矛盾的表述。"}</p>
      <Field label="随研究修订一并处理">
        <select value={choice} onChange={e => {setChoice(e.target.value as SummaryChoice);setError("");}} className="min-h-11 rounded-control bg-bg-sunk p-2">
          <option value="">请选择处理方式</option>
          <option value="derive">撤销人工概要，使用系统概要</option>
          {review==="review" && <option value="keep">已核对，保留原概要</option>}
          {review==="review" && <option value="replace">同时更正概要</option>}
        </select>
      </Field>
      </>}
      {hasDraft && (review!=="review" || choice!=="replace") && <div className="space-y-2">
        <p role="status" className="text-hot">还有未提交的概要草稿。请修改研究结构并选择同时更正概要，或放弃草稿。</p>
        <Field label="未提交的概要草稿"><Textarea rows={3} value={replacement} readOnly /></Field>
        <Button type="button" size="sm" onClick={() => {setReplacement(initial.summary);setError("");}}>放弃概要草稿</Button>
      </div>}
      {review==="review" && choice==="replace" && <>
        <Field label="更正后的公开概要" hint="仅填写经来源核实的结论。请勿粘贴私有材料或内部备注。">
          <Textarea rows={4} aria-invalid={overSummary} value={replacement} onChange={e => {setReplacement(e.target.value);setError("");}} />
        </Field>
        <p className="text-[12px] text-ink-3">{summaryLength} / {SUMMARY_LIMIT} 字符，首尾空白不计。</p>
        {overSummary && <p role="alert" className="text-hot">概要超出 {summaryLength - SUMMARY_LIMIT} 个字符。已保留全文，请精简后再发布。</p>}
      </>}
    </fieldset>}
    </fieldset>
    {isSaving && <p role="status">正在保存，请保留此窗口。</p>}
    {error && <p role="alert" className="text-hot">{error}</p>}
  </ReasonDialog>
  </div>
  <ReasonDialog open={retry} title="重试研究整理" description="由下次定时批处理执行，继续受每日最多 20 篇旧稿及当前模型调用预算限制。材料不足时保留索引，正常采集与阅读不受影响。" busy={pending === "research-retry"} onClose={() => setRetry(false)} confirmLabel="安排重试" requireReason={false} onSubmit={async () => (await run("POST",`${base}/rerun`,{step:"research"},{label:"research-retry",success:"已安排下一次研究整理"})) !== null} />
  </div>;
}
