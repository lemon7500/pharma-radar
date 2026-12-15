import { lazy, Suspense, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { SiteItemDetail } from "@aihot/contracts/site";
import { INDEX_CONTENT_SUMMARY } from "@aihot/contracts/site";
import { researchBasisLabel, DOCUMENT_TYPES, SOURCE_ORIGINS, RESEARCH_CLAIMS } from "@aihot/contracts/research";
import { recordRead } from "../../lib/local-state";
import { StarButton } from "../feed/parts";
import { ResearchTags } from "./ResearchRecord";
import { siteUrl } from "../../lib/seo";
import { publicationTime, publicationLabel, mergedPublicationNotice } from "@aihot/contracts/publication-time";
function repeatsFindings(summary: string, results?: string | null, limitations?: string | null) {
  // Match only what the reader sees. Keep punctuation, qualifiers and numbers intact.
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  if (!results?.trim()) return false;
  return normalize(summary) === normalize([results, limitations].filter(Boolean).join(" "));
}

const PosterSheet = lazy(() => import("../item/PosterSheet"));
export function ResearchDetail({ item }: { item:SiteItemDetail }) {
  const navigate = useNavigate(); const [message,setMessage] = useState(""); const [poster,setPoster] = useState(false);
  useEffect(() => {
    let active = true;
    void recordRead(item.id).then(saved => { if (active && !saved) setMessage("已读状态暂未保存。你仍可继续阅读。"); });
    return () => { active = false; };
  }, [item.id]);
  const index = item.contentStage === "index";
  const title = index ? item.originalTitle || item.title : item.title;
  const r = !index && item.readingMode === "summary-only" ? null : item.research;
  const b = r?.bibliography;
  const doi = b?.doi?.trim();
  const doiUrl = doi && /^10\.\d{4,9}\/\S+$/.test(doi) && !doi.split("/").some(s => s === "." || s === "..")
    ? "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/") : null;
  const pubmedUrl = b?.pmid && /^[1-9]\d{0,8}$/.test(b.pmid) ? `https://pubmed.ncbi.nlm.nih.gov/${b.pmid}/` : null;
  const doiLink = doiUrl && doiUrl !== item.links.original && <a href={doiUrl} target="_blank" rel="noopener noreferrer">通过 DOI 查看 ↗</a>;
  const pubmedLink = pubmedUrl && pubmedUrl !== item.links.original && <a href={pubmedUrl} target="_blank" rel="noopener noreferrer">PubMed 记录 ↗</a>;
  const ready = !index && r?.status === "ready";
  const copy = async () => { try { await navigator.clipboard.writeText(`${title}\n${siteUrl()}/items/${item.id}`); setMessage("阅读链接已复制"); } catch { setMessage("暂时无法复制，请使用浏览器分享此页面"); } };
  const back = () => window.history.state?.idx > 0 ? navigate(-1) : navigate("/all");
  const form = (index ? b?.publicationTypes.join("；") : DOCUMENT_TYPES.find(v => v.key === r?.documentType)?.label) || "文献类型待确认";
  const original = index ? null : item.body?.zh || item.body?.original;
  const time = item.publicationTime ?? publicationTime(item);
  const sections = RESEARCH_CLAIMS.map(c => r?.documentType === "review" && c.key === "results" ? { ...c, label: "综述要点" } : c);
  const present = index ? [] : sections.filter(c => r?.claims[c.key]);
  const missing = index ? [] : sections.filter(c => !r?.claims[c.key]);
  const actions = <div className="reading-actions reading-primary-actions"><a href={item.links.original} target="_blank" rel="noopener noreferrer">阅读原文 ↗</a>{doiLink || pubmedLink}<StarButton item={index ? {...item,title,summary:INDEX_CONTENT_SUMMARY,selected:false} : item} size={44} /><button type="button" onClick={() => void copy()}>复制链接</button>{!index && <button type="button" onClick={() => setPoster(true)}>分享图</button>}{!index && item.markdownAvailable && <a href={`/items/${item.id}/markdown`} download>导出笔记</a>}</div>;
  return <article className="research-detail">
    <div className="reading-topline"><button onClick={back} type="button">← 返回资料</button><span className="journal-kicker">{index ? "LITERATURE INDEX" : "RESEARCH READING NOTE"}</span></div>
    <header className="research-title"><div className="record-meta"><span>{b?.journal || item.source.name}</span><span>{form}</span>{b?.isPreprint && <span>预印本 · 尚未确认同行评议</span>}</div><h1>{title}</h1>{item.originalTitle && item.originalTitle !== title && <p className="original-title" lang="en">{item.originalTitle}</p>}<div className="record-meta mb-3"><time dateTime={time.date || undefined}>{publicationLabel(time)} · {item.canonicalId ? "旧入口记录的发表时间" : "发表"}</time>{!index && <><span>{SOURCE_ORIGINS.find(v => v.key === r?.origin)?.label || "来源属性待确认"}</span><span>{r ? researchBasisLabel(r) : "材料范围待整理"}</span></>}</div><ResearchTags item={item} />{actions}<p className="reading-message" role="status">{message}</p></header>
    <div className="reading-layout"><div className="reading-content">
      {item.canonicalId && <p className="mb-6 text-[13px] text-ink-3">{mergedPublicationNotice(time.date, item.canonicalPublicationDate)}<Link className="text-accent underline" to={`/items/${item.canonicalId}`}>查看主记录 →</Link></p>}
      <section className="material-scope" aria-labelledby="scope-title">
        {index ? <><h2 id="scope-title">资料索引</h2><p>{INDEX_CONTENT_SUMMARY}</p></> : <>
        <h2 id="scope-title">本篇导读的材料范围</h2>
        <strong>{r ? researchBasisLabel(r) : "材料范围待整理"}</strong>
        {r?.materialKind === "abstract-supplement" && <p>已核对公开摘要与补充材料，尚未核对论文正文。补充材料中的实验信息不能替代完整的方法与结果。</p>}
        <p>{ready ? "下方研究信息从已获取材料中整理；不能替代阅读全文和评价研究质量。局限尚未整理时，不代表研究没有局限。" : r?.status === "insufficient" ? "当前仅获取标题、过短内容或参考文献列表，暂不生成深入导读。保留文献索引与原文入口，研究方法、结果和证据阶段待确认。" : "已核对的研究信息在下方展示，导读尚未满足基本完整度。缺少依据的字段保留为空，请结合原文核对。"}</p>
        {!!r?.materialSources?.length && <ul className="material-source-links" aria-label="已核对的来源材料">{r.materialSources.map(s => <li key={s.url}><a href={s.url} target="_blank" rel="noopener noreferrer">{s.label} ↗</a></li>)}</ul>}
        </>}
      </section>
      {ready && item.summary && (
        repeatsFindings(item.summary, r.claims.results, r.claims.limitations)
          ? <details key={item.id} className="research-abstract mb-8">
              <summary className="cursor-pointer py-3 text-sm font-semibold text-accent-ink">阅读概要</summary>
              <p>{item.summary}</p>
            </details>
          : <section className="research-abstract"><h2>阅读概要</h2><p>{item.summary}</p></section>
      )}
      {ready && item.reason && <aside className="reading-significance"><h2>为什么值得读</h2><p>{item.reason}</p></aside>}
      <div className="research-claim-sections">{present.map(c => <section id={`research-${c.key}`} key={c.key}><h2>{c.label}</h2><p>{r!.claims[c.key]}</p></section>)}{!!missing.length && <section id="research-missing"><h2>待核对的信息</h2><p className="claim-missing">{missing.map(c => c.label).join("、")}：这些字段尚未形成有来源支持的导读内容，请结合原文核对。</p></section>}</div>
      {original && item.readingMode !== "summary-only" && <section className="research-source-body"><h2>{item.body?.zhKind === "translation" ? "来源正文 · AI 翻译" : "已授权展示的来源正文"}</h2><div className="prose" dangerouslySetInnerHTML={{__html:original}} /></section>}
      <section className="research-citation" id="research-citation"><h2>{item.canonicalId ? "旧记录引用与原文" : "引用与原文"}</h2><p>{b?.authors.length ? b.authors.slice(0,3).join(", ") + (b.authors.length > 3 ? ", et al. " : ". ") : ""}{(item.originalTitle || item.title).replace(/[.。]+$/, "")}. {b?.journal || item.source.name}{time.date ? `, ${time.date}` : ""}{b?.doi ? `. DOI: ${b.doi}` : ""}.</p>
        {item.canonicalId && item.canonicalPublicationDate && time.date !== item.canonicalPublicationDate && (
          <p>主记录显示 {item.canonicalPublicationDate}。引用前请<Link className="text-accent underline" to={`/items/${item.canonicalId}`}>核对主记录的发表日期</Link>。</p>
        )}
        <a href={item.links.original} target="_blank" rel="noopener noreferrer">打开来源原文 ↗</a>{doiLink}{pubmedLink}</section>
    </div><aside className="reading-rail" aria-label="文献信息与阅读操作">
      <section className="reading-toc"><h2>阅读导航</h2>{present.map(c => <a href={`#research-${c.key}`} key={c.key}>{c.label}</a>)}{!!missing.length && <a href="#research-missing">待核对的信息</a>}<a href="#research-citation">引用与原文</a></section>
      <section><h2>文献信息</h2><dl><dt>作者</dt><dd>{b?.authors.length ? b.authors.length > 3 ? <details><summary>{b.authors.slice(0,3).join("；")} 等 {b.authors.length} 位作者</summary><p>{b.authors.join("；")}</p></details> : b.authors.join("；") : "待确认"}</dd><dt>期刊／来源</dt><dd>{b?.journal || item.source.name}</dd><dt>{item.canonicalId ? "旧入口发表日期" : "发表日期"}</dt><dd>{publicationLabel(time)}{time.precision === "day" && " · 来源提供日期"}</dd><dt>DOI</dt><dd>{doiUrl ? <a href={doiUrl} target="_blank" rel="noopener noreferrer" className="mono">{doi}</a> : doi || "待确认"}</dd>{b?.pmid && <><dt>PMID</dt><dd className="mono">{b.pmid}</dd></>}<dt>文献类型</dt><dd>{form}</dd>{!index && <><dt>来源属性</dt><dd>{SOURCE_ORIGINS.find(v => v.key === r?.origin)?.label || "待确认"}</dd></>}<dt>收录时间</dt><dd>{new Date(item.discoveredAt).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})} (UTC+08:00)</dd></dl></section>
      <section><h2>阅读提示</h2><p>{index ? "文献信息来自来源自身的记录。研究导读整理期间，请通过原文核对研究设计与结论。" : "研究阶段说明实验在哪一层开展。体外与动物结果不能直接当作人体疗效，来源属性也不等于证据质量。"}</p><Link to={`/feedback?item=${item.id}`}>报告元数据或导读问题 ↗</Link></section>
      {!!item.researchSources?.length && <section id="research-sources"><h2>收录来源</h2>{item.researchSources.map(s=><a href={s.url} target="_blank" rel="noopener noreferrer" key={s.url+s.name}>{s.name} ↗</a>)}</section>}
    </aside></div>
    {poster && <Suspense fallback={<p role="status">正在准备分享图…</p>}><PosterSheet id={item.id} title={item.title} open={poster} onClose={() => setPoster(false)} /></Suspense>}
  </article>;
}
