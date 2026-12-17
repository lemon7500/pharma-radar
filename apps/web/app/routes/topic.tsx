import { useContext, useEffect, useState } from "react";
import { TopicHandoff } from "../lib/library-return-focus";
import { SITE } from "@aihot/industry/site";
import { currentPageRetryHref, PageLoadError, timelineRetryHash } from "../components/ui/PageLoadError";
import { isRouteErrorResponse, Link, redirect, useLoaderData, useLocation, useRouteError, useSearchParams } from "react-router";
import type { Route } from "./+types/topic";
import type { FeedItemSummary } from "@aihot/contracts/site";
import { RESEARCH_AREAS, RESEARCH_FOCI } from "@aihot/contracts/research";
import { loadOr404, queryString } from "../lib/api.server";
import { breadcrumbLd, pageMeta, titled } from "../lib/seo";
import { hrefWith, useReaderNavigation } from "../features/feed/Filters";
import { Pagination } from "../features/feed/DayList";
import { ResearchList } from "../features/research/ResearchRecord";
import { usePublicationDays, PublicationNavigator, PublicationRange, ResearchTimeline } from "../features/research/ResearchTimeline";
interface TopicPageData { topic:{slug:string;name:string;definition:string;total:number;indexable:boolean;related:Array<{slug:string;name:string}>}; items:FeedItemSummary[]; page:number;pageCount:number;filteredTotal:number;area:string|null; }
export function headers({ errorHeaders }: Route.HeadersArgs) {
  return { "Cache-Control": errorHeaders ? "no-store" : "public, max-age=0, s-maxage=60" };
}
export async function loader({ params, request }: Route.LoaderArgs) {
  const page = params.page ? Number(params.page) : 1;
  const sp = new URL(request.url).searchParams;
  if (params.page !== undefined && (!/^\d+$/.test(params.page) || page < 1)) throw new Response("Not found", {status:404});
  if (params.page === "1") throw redirect(`/topics/${params.slug}${sp.size ? "?"+sp : ""}`,308);
  return { data:await loadOr404<TopicPageData>(`/api/site/research/topics/${encodeURIComponent(params.slug)}` + queryString({page,area:sp.get("area"),from:sp.get("from"),to:sp.get("to")}),{ signal:request.signal }) };
}
// Keep the shell mounted so an explicit library visit can finish even if
// refreshing the topic failed. A return visit retries the original topic URL.
export function ErrorBoundary() {
  const error = useRouteError();
  const location = useLocation();
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  return <PageLoadError status={isRouteErrorResponse(error) ? error.status : 500}
    retryHref={currentPageRetryHref(location.pathname, location.search, mounted ? timelineRetryHash(location) : "")} />;
}
export function meta({ loaderData, error }: Route.MetaArgs) {
  if (!loaderData || error) {
    const missing = isRouteErrorResponse(error) && error.status === 404;
    return [{ title: titled(missing ? "专题不存在" : "暂时无法加载") }, { name: "robots", content: "noindex" }];
  }
  const { topic, page } = loaderData.data;
  const path = page > 1 ? `/topics/${topic.slug}/page/${page}` : `/topics/${topic.slug}`;
  return pageMeta({ title:page > 1 ? `${topic.name} · 第 ${page} 页` : topic.name, description:topic.definition,path,noindex:!topic.indexable,jsonLd:breadcrumbLd([{name:SITE.name,path:"/"},{name:"专题",path:"/topics"},{name:topic.name,path:`/topics/${topic.slug}`}]) });
}
export default function TopicPage() {
  const { data } = useLoaderData<typeof loader>();
  const [current] = useSearchParams();
  const handoff = useContext(TopicHandoff);
  const { topic, items, page, pageCount } = data;
  const days = usePublicationDays();
  const { params, loading } = useReaderNavigation("/topics/" + topic.slug);
  const area = loading ? params.get("area") : data.area;
  const stalePage = !items.length && data.filteredTotal > 0 && page > pageCount;
  const base = `/topics/${topic.slug}`;
  const href = (p:number) => hrefWith(p <= 1 ? base : `${base}/page/${p}`, params, {});
  const areaHref = (area:string|null) => hrefWith(base, params, { area });
  const viewHref = (view:string|null) => hrefWith(base, params, { view });
  const byArea = current.get("view") === "areas";
  const focus = RESEARCH_FOCI.find(f => f.key === topic.slug);
  const libraryHref = hrefWith("/all", new URLSearchParams(), {
    [focus ? "focus" : "topic"]: topic.slug, area, from: params.get("from"), to: params.get("to"),
  });
  const groups = [...RESEARCH_AREAS.map(a => ({...a,items:items.filter(i => i.research?.areas.includes(a.key))})),{key:"pending",label:"研究环节待整理",description:"",items:items.filter(i => !i.research?.areas.length)}];
  return <div className="topic-page"><header className="topic-intro"><Link to="/topics" className="journal-kicker">← ALL SUBJECTS</Link><h1>{topic.name}</h1><p>{topic.definition}</p><div className="topic-status"><span><strong>{topic.total}</strong> 条已收录资料</span>
      <Link to={libraryHref} onClick={event => { if (loading) handoff?.open(event, libraryHref); }}>在资料库组合筛选 ↗</Link>
      {focus ? <Link to={`/agent?tab=rss#rss-${focus.key}`}>订阅近 7 天分类精选 ↗</Link>
        : <Link to="/agent?tab=rss">查看 RSS 订阅 ↗</Link>}
    </div></header>
    <nav className="topic-area-nav" aria-label="按研究环节查看"><Link to={areaHref(null)} aria-current={!area ? "true":undefined}>全部环节</Link>{RESEARCH_AREAS.map(a => <Link to={areaHref(a.key)} key={a.key} aria-current={area === a.key ? "true":undefined}>{a.label}</Link>)}</nav>
    <div className="reader-switches"><nav aria-label="专题阅读方式"><Link to={viewHref(null)} aria-current={!byArea ? "page":undefined}>发表时间线</Link><Link to={viewHref("areas")} aria-current={byArea ? "page":undefined}>按研究环节</Link></nav><span>{loading ? "上一次结果" : "当前条件"} {data.filteredTotal} 条</span></div>
    {loading && (handoff?.waiting ? <div className="mb-3 flex items-center gap-3 text-[13px]">
      <p role="status">仍显示上次结果。更新后将按所选条件打开资料库。</p>
      <button type="button" className="shrink-0 px-2 py-3 underline" onClick={handoff.cancel}>留在专题</button>
    </div> : <p role="status" className="mb-3 text-[13px] text-ink-3">正在更新专题，当前仍显示上一次的结果。</p>)}
    <div className="reader-home-layout"><div aria-busy={loading}>{byArea ? <><PublicationRange base={`/topics/${topic.slug}`} /><p className="topic-scope">本页资料按研究环节整理，跨环节研究可出现在多个分节。</p>{groups.filter(g => g.items.length).map(g => <section className="topic-section" key={g.key}><div className="section-heading"><h2>{g.label}</h2><span>本页 {g.items.length} 条</span></div><ResearchList items={g.items} /></section>)}</> : <ResearchTimeline days={days} items={items} />}
    {!loading && stalePage && <div className="library-empty"><h2>这一页已超出当前结果范围</h2><Link to={href(1)}>返回第 1 页，保留筛选条件 →</Link></div>}
    {!loading && !stalePage && !items.length && <div className="library-empty"><h2>这个方向暂时没有匹配资料</h2><p>研究结构会逐步补齐，你可以浏览其他环节或资料库。</p>{area ? <Link to={areaHref(null)}>查看全部环节 →</Link> : params.has("from") || params.has("to") ? <Link to={hrefWith(`/topics/${topic.slug}`,params,{from:null,to:null})}>清除日期范围 →</Link> : <Link to="/all">浏览资料库 →</Link>}</div>}
    {!loading && !stalePage && <Pagination page={page} pageCount={pageCount} href={href} />}
    </div><aside className="reader-home-rail">{!byArea && <PublicationNavigator onReveal={days.reveal} items={items} base={`/topics/${topic.slug}`} />}</aside></div>
    {!!topic.related.length && <aside className="related-subjects"><h2>相关方向</h2>{topic.related.map(t => <Link to={`/topics/${t.slug}`} key={t.slug}>{t.name} ↗</Link>)}</aside>}
  </div>;
}
