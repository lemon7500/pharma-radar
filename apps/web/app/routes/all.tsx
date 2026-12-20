import { isRouteErrorResponse, Link, useLoaderData, useRouteError, useLocation, useNavigationType, useSearchParams } from "react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEntrance } from "../lib/hydration";
import type { Route } from "./+types/all";
import type { PoolResponse } from "@aihot/contracts/site";
import { libraryBusyHref, librarySearchFields, librarySearchHref, librarySearchScope, safeLibraryRetryHref } from "../lib/library-search";
import { loadOr404, queryString } from "../lib/api.server";
import { pageMeta, siteUrl, titled } from "../lib/seo";
import { currentPageRetryHref, PageLoadError } from "../components/ui/PageLoadError";
import { CopyButton } from "../components/CodeBlock";
import { SearchField, hrefWith, useReaderNavigation } from "../features/feed/Filters";
import { Pagination } from "../features/feed/DayList";
import { ResearchList } from "../features/research/ResearchRecord";
import { FacetFilters } from "../features/research/FacetFilters";
import { PublicationRange } from "../features/research/ResearchTimeline";
export async function loader({ request }: Route.LoaderArgs) {
  const sp = new URL(request.url).searchParams;
  const fields = librarySearchFields(sp);
  return { data: await loadOr404<PoolResponse>("/api/site/pool" + queryString(fields), { signal: request.signal, busyRedirect: libraryBusyHref(sp) }) };
}
// Keep the document, its stylesheet and the reader's navigation mounted on a failed search.
export function ErrorBoundary() {
  const error = useRouteError();
  const { pathname, search } = useLocation();
  const status = isRouteErrorResponse(error) ? error.status : 500;
  return <PageLoadError status={status} retryHref={currentPageRetryHref(pathname, search)} />;
}

export function meta({ loaderData, error }: Route.MetaArgs) {
  if (!loaderData || error) {
    const notFound = isRouteErrorResponse(error) && error.status === 404;
    return [{ title: titled(notFound ? "页面不存在" : "暂时无法加载") }, { name: "robots", content: "noindex" }];
  }
  return pageMeta({ title: loaderData.data.filters.q ? "检索：" + loaderData.data.filters.q : "资料库", description: "按研究环节、重点专题、内容形式和证据阶段检索药学资料。", path: "/all", noindex: !!loaderData.data.filters.q });
}
// A cached response can outlive an editorial correction or withdrawal.
export function headers() { return { "Cache-Control": "private, no-store" }; }
// A busy redirect saves the scroll position again after the pending filters
// have rendered. A shorter page (especially an empty result on mobile) can
// clamp that offset. Reserve the last committed height only during the wait.
function useLibraryHeight(loading: boolean) {
  const page = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    const node = page.current;
    if (!node) return;
    if (loading) {
      if (height.current) node.style.minHeight = height.current + "px";
      return () => { node.style.minHeight = ""; };
    }
    const measure = () => { height.current = node.offsetHeight; };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading]);
  return page;
}

export default function AllPage() {
  const { data } = useLoaderData<typeof loader>();
  // Hydration is reported as POP too. Only the first document render may
  // autofocus on POP, including when paging leaves this route mounted.
  const clientMount = useEntrance();
  const [initialDocument, setInitialDocument] = useState(!clientMount);
  useEffect(() => { setInitialDocument(false); }, []);
  const action = useNavigationType();
  const { search } = useLocation();
  const focusSearch = (initialDocument || action !== "POP") && new URLSearchParams(search).get("search") === "1";
  const { params, loading } = useReaderNavigation("/all");
  const stalePage = !data.items.length && data.total > 0 && data.page > data.pageCount;
  // Match the loader's allowlist. Never share the draft, tracking parameters or a pending navigation.
  const committed = new URLSearchParams(search);
  if (!data.total) committed.delete("page");
  const revisit = loading || stalePage ? null : librarySearchHref(committed);
  const keep = librarySearchScope(params);
  const filters = loading ? librarySearchFields(params) : data.filters;
  const pageHref = (p: number) => { const sp = new URLSearchParams(search); sp.delete("cursor"); sp.delete("search"); p > 1 ? sp.set("page",String(p)) : sp.delete("page"); return "/all" + (sp.size ? "?" + sp : ""); };
  const page = useLibraryHeight(loading);
  return <div className="library-page" ref={page} style={loading ? { overflowAnchor: "none" } : undefined}>
    <header className="reader-page-header"><div><h1>资料库</h1><p>按研究环节、专题、证据与发表日期组合检索</p></div><SearchField variant="bar" defaultValue={data.filters.q || ""} keep={keep} autoFocus={focusSearch} /></header>
    <div className="library-layout"><aside className="library-filter-panel"><FacetFilters /><details className="library-date-panel" open><summary>发表日期</summary><PublicationRange /></details>
      <details className="mb-3 border-t border-line text-[13px]">
        <summary className="min-h-11 cursor-pointer py-3 font-semibold">保存检索链接</summary>
        {revisit ? <>
          <p className="text-ink-3">链接包含已提交的关键词、筛选条件、排序和页码。没有结果时从第 1 页重新检索。分享前请检查。再次打开时，结果可能更新。</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <CopyButton text={siteUrl() + revisit} label="复制检索链接" className="min-h-11" />
            <a href={revisit} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-accent underline">打开检索链接 ↗</a>
          </div>
          <p className="text-ink-3">也可以右键或长按链接复制，或打开后加入浏览器书签。</p>
        </> : <p role="status">{loading ? "检索结果更新后即可复制。" : "请返回第 1 页再保存链接。"}</p>}
      </details>
    </aside><div className="library-results">
    <div className="library-toolbar"><span aria-live="polite">{data.filters.q && <>“{data.filters.q}” · </>}找到 <strong className="num">{data.total >= 2000 ? "2000+" : data.total}</strong> 条资料</span><nav aria-label="结果排序">
      <Link to={hrefWith("/all",params,{sort:null,tab:null})} aria-current={filters.sort !== "oldest" && filters.tab !== "relevance" ? "true" : undefined}>发表最新</Link>
      <Link to={hrefWith("/all",params,{sort:"oldest",tab:null})} aria-current={filters.sort === "oldest" ? "true" : undefined}>发表最早</Link>
      {filters.q && <Link to={hrefWith("/all",params,{tab:"relevance",sort:null})} aria-current={filters.tab === "relevance" ? "true" : undefined}>相关度</Link>}
    </nav></div>
    {/* Keep the progress message outside the result flow and disable stale page links. */}
    {loading && <p role="status" className="pointer-events-none fixed inset-x-4 bottom-24 z-40 mx-auto w-fit max-w-[calc(100%-2rem)] rounded-md border border-line-strong bg-surface px-3 py-2 text-[13px] text-ink shadow-sm">正在加载检索结果，暂时保留上一次的结果。</p>}
    <div aria-busy={loading} className={loading ? "opacity-60" : ""}>
      {data.items.length ? <ResearchList items={data.items} /> : loading ? null : stalePage ? (
        <div className="library-empty"><h2>这一页已超出当前结果范围</h2><Link to={pageHref(1)}>返回第 1 页，保留检索条件 →</Link></div>
      ) : <div className="library-empty"><h2>暂时没有匹配的资料</h2><p>可以减少筛选条件、换一个关键词，或浏览全部已收录内容。研究结构尚未补齐的资料可能暂不匹配证据筛选。</p><Link to="/all">清除条件，浏览资料库 →</Link></div>}
    </div>
    {!stalePage && data.pageCount > 1 && (!loading || data.items.length > 0) &&
      <div inert={loading} className={loading ? "invisible" : undefined}>
        <Pagination page={data.page} pageCount={data.pageCount} href={pageHref} />
      </div>}
    </div></div>
  </div>;
}
export function SearchBusy() {
  const [params] = useSearchParams();
  const retry = safeLibraryRetryHref(params.get("retry"));
  // One search should occupy a single history entry, even after multiple retries.
  return <div className="library-empty"><h1>检索暂时繁忙</h1><p>请稍后按原条件重试，或浏览全部已收录资料。</p><div className="flex flex-wrap gap-x-6"><Link to={retry} replace>按原条件重试 →</Link><Link to="/all">浏览全部资料 →</Link></div></div>;
}
