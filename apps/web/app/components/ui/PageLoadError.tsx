import type { MouseEvent } from "react";
import { Link } from "react-router";
import { isValidDate } from "@aihot/contracts/time";
import { RingMark } from "../Logo";
import { buttonClass } from "./Controls";

export function currentPageRetryHref(pathname: string, search: string, hash = "") {
  if (!pathname.startsWith("/") || pathname.startsWith("//") || /[\\?#\u0000-\u0020]/.test(pathname)) return "/";
  if ((search && !search.startsWith("?")) || /[#\u0000-\u0020]/.test(search)) return pathname;
  // Keep in-page document anchors without accepting arbitrary URL syntax.
  return pathname + search + (/^#[A-Za-z][A-Za-z0-9_-]*$/.test(hash) ? hash : "");
}

// Only the two publication timelines render day sections. The topic area view has none.
export function timelineRetryHash({ pathname, search, hash }: Pick<Location, "pathname" | "search" | "hash">) {
  if (!hash.startsWith("#day-")) return "";
  if (pathname !== "/" && (!/^\/topics\/[^/]+(?:\/page\/\d+)?\/?$/.test(pathname) ||
    new URLSearchParams(search).get("view") === "areas")) return "";
  return hash === "#day-unknown" || isValidDate(hash.slice(5)) ? hash : "";
}

// A link to the current fragment can otherwise leave the reader on the failed document.
function reloadCurrentAnchor(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const link = event.currentTarget;
  if (!link.hash || link.href !== window.location.href) return;
  event.preventDefault();
  // A reload can restore the error page's scroll offset instead of following the
  // fragment. Keep a one-use hint on this history entry, never in site storage.
  try {
    history.replaceState({ ...history.state, retryAnchor: link.hash, retryScrollY: window.scrollY }, "");
  } catch { /* A restricted history API must not prevent a real reload. */ }
  window.location.reload();
}

export function restoreRetryAnchor(view: Window = window) {
  let retryAnchor: string;
  let previousY: unknown;
  try {
    const { history } = view;
    const state = history.state;
    if (typeof state?.retryAnchor !== "string") return;
    const { retryAnchor: fragment, retryScrollY, ...rest } = state;
    retryAnchor = fragment;
    previousY = retryScrollY;
    history.replaceState(rest, "");
  } catch { return; }
  const { location, document, scrollY, innerHeight } = view;
  if (retryAnchor !== location.hash || !/^#[A-Za-z][A-Za-z0-9_-]*$/.test(retryAnchor)) return;
  // On short screens even bringing the retry button into view can scroll the
  // error document. Correct that inherited offset, but leave a new scroll alone.
  const inherited = typeof previousY === "number" && Number.isFinite(previousY) && previousY >= 0 &&
    Math.abs(scrollY - previousY) <= 1;
  if (scrollY !== 0 && !inherited) return;
  const target = document.getElementById(retryAnchor.slice(1));
  if (!target) return;
  const top = target.getBoundingClientRect().top;
  if (top < 0 || top >= innerHeight - 48) {
    target.scrollIntoView({ block: "start", behavior: "instant" });
  }
}

type Retry = { pending: boolean; onClick: (event: MouseEvent<HTMLAnchorElement>) => void };

export function PageLoadError({ status, retryHref, retry }: { status: number; retryHref: string; retry?: Retry }) {
  const notFound = status === 404;
  return <div className="flex min-h-[70vh] items-center justify-center px-2 py-16">
    <div className="max-w-sm text-center">
      <RingMark className="mx-auto mb-5 size-10 text-accent" />
      <div className="mono text-[12px] text-ink-4">{status}</div>
      <h1 className="mt-1.5 text-[20px] font-bold text-ink">{notFound ? "这里没有内容" : "暂时无法加载"}</h1>
      <p className="mt-2 text-[13.5px] leading-relaxed text-ink-3">
        {notFound ? "你访问的页面不存在，或内容已不再公开。" : "本页暂时无法加载，请稍后重新加载此页。保存在当前浏览器的收藏不会因服务加载失败而被删除。"}
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2.5">
        {!notFound && <Link to={retryHref} reloadDocument onClick={retry?.onClick ?? reloadCurrentAnchor}
          aria-busy={retry?.pending || undefined} className={buttonClass("primary")}>
          {retry?.pending ? "正在重新加载…" : "重新加载此页"}
        </Link>}
        <Link to="/" className={buttonClass(notFound ? "primary" : "secondary")}>回到导读</Link>
        <Link to="/all" className={buttonClass("secondary")}>浏览资料库</Link>
      </div>
    </div>
  </div>;
}
