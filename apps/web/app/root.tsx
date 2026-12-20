import { titled } from "./lib/seo";
import { SITE } from "@aihot/industry/site";
import {
  isRouteErrorResponse, Link, Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData, useLocation, useNavigation, useRouteError, useRouteLoaderData,
  type ShouldRevalidateFunction,
} from "react-router";
import { useEffect, useState, type ReactNode } from "react";
import type { Route } from "./+types/root";
import "./app.css";
import { Sidebar } from "./components/shell/Sidebar";
import { JournalFooter } from "./components/shell/Masthead";
import { buttonClass } from "./components/ui/Controls";
import { Wordmark } from "./components/Logo";
import { MobileTabBar } from "./components/shell/MobileTabBar";
import { BackToTop, NavigationProgress } from "./components/shell/Chrome";
import { currentPageRetryHref, PageLoadError, restoreRetryAnchor, timelineRetryHash } from "./components/ui/PageLoadError";
import { restoreDocumentTheme, THEME_BOOT_SCRIPT } from "./lib/local-state";
import { apiGet } from "./lib/api.server";
import { useHydratedFlag } from "./lib/hydration";
import { TopicHandoff, useLibraryReturnFocus, useTopicHandoff } from "./lib/library-return-focus";

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/favicon.ico", sizes: "any" },
  { rel: "icon", type: "image/png", href: "/icon.png" },
  { rel: "apple-touch-icon", href: "/apple-icon.png" },
  { rel: "manifest", href: "/manifest.webmanifest" },
  { rel: "alternate", type: "application/rss+xml", title: `${SITE.name} — 精选`, href: "/feed.xml" },
];

interface SiteMeta {
  changelogVersion: string | null;
}

export async function loader({ request }: Route.LoaderArgs) {
  try {
    return await apiGet<SiteMeta>("/api/site/meta", { signal: request.signal });
  } catch {
    return { changelogVersion: null } satisfies SiteMeta;
  }
}

export const shouldRevalidate: ShouldRevalidateFunction = () => false;

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html ref={restoreDocumentTheme} lang={SITE.locale} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#F6F3ED" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#101D2A" />
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration getKey={(location) => location.key} />
        <Scripts />
      </body>
    </html>
  );
}

/** Only a page nobody matched falls back to this; every page names itself. */
export function meta({ error }: Route.MetaArgs) {
  if (!error) return [];
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  return [{ title: titled(notFound ? "页面不存在" : "暂时无法加载") }, { name: "robots", content: "noindex" }];
}

/** Sidebar, main column and phone tab bar around a page (or an error). */
function SiteShell({ changelogVersion, children }: { changelogVersion: string | null; children: ReactNode }) {
  const navigation = useNavigation();
  const captureOpening = useLibraryReturnFocus();
  const handoff = useTopicHandoff();
  return (
    <div className="research-site min-h-dvh">
      <NavigationProgress active={navigation.state === "loading"} />
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-control focus:bg-surface focus:px-3 focus:py-2">
        跳到正文
      </a>
      <Sidebar changelogVersion={changelogVersion} />
      <div className="reader-main">
        <header className="reader-mobile-brand"><Link to="/" aria-label="Pharma Radar 首页"><Wordmark size={22} /></Link><Link to="/all?search=1">检索</Link></header>
        <main id="main" className="journal-main" onClickCapture={captureOpening}>
          <TopicHandoff.Provider value={handoff}>{children}</TopicHandoff.Provider>
        </main>
        <JournalFooter />
      </div>
      <MobileTabBar changelogVersion={changelogVersion} />
      <BackToTop />
    </div>
  );
}

export default function App() {
  const meta = useLoaderData<typeof loader>();
  useHydratedFlag();
  const { pathname } = useLocation();
  // Consume the one-use hint on document load even if the date left the current page.
  useEffect(() => {
    if (!timelineRetryHash(window.location)) return;
    const frame = requestAnimationFrame(() => restoreRetryAnchor());
    return () => cancelAnimationFrame(frame);
  }, []);
  // The admin has its own chrome.
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return <Outlet />;
  return (
    <SiteShell changelogVersion={meta.changelogVersion}>
      <Outlet />
    </SiteShell>
  );
}

// A failed loader (including a periodic refresh) can replace the whole admin
// layout. Use ordinary document links so recovery never repeats an action.
function AdminLoadError({ status, pathname, retryHref }: { status: number; pathname: string; retryHref: string }) {
  const login = /^\/admin\/login\/*$/i.test(pathname);
  const transient = status >= 500 || status === 408;
  const title = status === 401 ? "请重新登录" : status === 429 ? "请求过于频繁"
    : transient ? (login ? "暂时无法打开登录页" : "暂时无法加载后台") : "无法打开此后台页面";
  const message = status === 401 ? "请在本站登录后继续。"
    : status === 429 ? "请稍后再打开页面，避免连续刷新或提交。"
    : !transient ? "请核对页面地址和访问权限。"
    : login ? "请稍后重新打开登录页。此页面无需输入密码。"
    : "请稍后重新读取页面。若刚刚提交过操作，请先核对处理结果，避免重复提交。";
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center bg-bg px-4 py-8 text-ink">
      <div className="w-full max-w-sm text-center">
        <Wordmark />
        <p className="mt-5 text-[13px] text-ink-3">后台 · {status}</p>
        <h1 className="mt-2 text-xl font-semibold">{title}</h1>
        <p role="alert" className="mt-3 text-sm leading-relaxed text-ink-2">{message}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          {transient ? <a href={retryHref} className={buttonClass("primary", "lg")}>{login ? "重新打开登录页" : "重新读取此页"}</a>
            : status === 401 ? <a href="/admin/login" className={buttonClass("primary", "lg")}>前往登录</a>
            : <a href="/" className={buttonClass("primary", "lg")}>回到导读</a>}
          {!login && status !== 401 && <form method="post" action="/api/auth/logout">
            <button type="submit" className={buttonClass("secondary", "lg")}>退出登录</button>
          </form>}
        </div>
      </div>
    </main>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const site = useRouteLoaderData<typeof loader>("root");
  const location = useLocation();
  const { pathname, search } = location;
  // Fragments never reach the server. Keep the first render identical to the HTML.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const retryHref = currentPageRetryHref(pathname, search, mounted ? timelineRetryHash(location) : "");
  if (/^\/admin(?:\/|$)/i.test(pathname)) return <AdminLoadError status={status} pathname={pathname} retryHref={retryHref} />;
  const body = <PageLoadError status={status} retryHref={retryHref} />;
  return <SiteShell changelogVersion={site?.changelogVersion ?? null}>{body}</SiteShell>;
}
