// Admin sign-in: the admin password (ADMIN_PASSWORD), and Feishu when it is configured. The form posts
// straight to the API, which sets the session cookie and sends the browser on.
import { redirectDocument, useLoaderData } from "react-router";
import type { Route } from "./+types/admin-login";
import { SITE } from "@aihot/industry/site";
import { adminSessionHint, loginTarget } from "../lib/admin.server";
import { adminLoginState } from "../lib/admin-login";
import { apiGet } from "../lib/api.server";
import { Wordmark } from "../components/Logo";
import { buttonClass } from "../components/ui/Controls";

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  // Older links may refer to the dashboard data route. Keep the admin-only guard below.
  const raw = url.searchParams.get("return") ?? "/admin";
  const target = raw.replace(/^\/admin\.data(?=\?|$)/, "/admin/_.data");
  let returnTo = "/admin";
  if (/^\/admin(?:\/|\?|$)/.test(target)) {
    const destination = new URL(target, url.origin);
    if (destination.origin === url.origin && /^\/admin(?:\/|$)/.test(destination.pathname)) {
      returnTo = loginTarget(destination);
      // Canonicalize old feedback return links before rendering the form or retry link.
      if (returnTo !== destination.pathname + destination.search) {
        const params = new URLSearchParams({ return: returnTo });
        if (url.searchParams.has("reauth")) params.set("reauth", "1");
        const error = url.searchParams.get("error");
        if (error) params.set("error", ["too-many", "unset", "wrong"].includes(error) ? error : "failed");
        throw redirectDocument(`/admin/login?${params}`);
      }
    }
  }
  const error = url.searchParams.get("error");
  const session = url.searchParams.has("error") || url.searchParams.has("reauth") ? "login" : await adminSessionHint(request);
  if (session === "resume") {
    // The link opens a protected document. No account fields, automatic redirects or session renewal.
    const target = new URL(returnTo, url.origin);
    const known = /^\/admin(?:\/(?:runs|content|sources|feedback|models|settings|audit|monitor|selectbench)|\/(?:content|sources|selectbench)\/[\w-]+)?\/?$/;
    const href = target.origin === url.origin && known.test(target.pathname) ? target.pathname + target.search : "/admin/runs";
    return { resume: href, explicit: false, recheckSession: false, checkPending: false, returnTo: href, canRecheck: false, message: null, password: false, feishu: false };
  }
  const options = await apiGet<{ password: boolean; feishu: boolean }>("/api/auth/options", { signal: request.signal }).catch(() => null);
  return {
    resume: null,
    explicit: url.searchParams.has("reauth"),
    recheckSession: error === "wrong" && !url.searchParams.has("reauth"),
    checkPending: session === "unknown",
    canRecheck: (typeof options?.password !== "boolean" || typeof options?.feishu !== "boolean") && error !== "too-many",
    returnTo,
    ...adminLoginState(options, error),
  };
}

export const meta: Route.MetaFunction = () => [{ title: `登录 · ${SITE.name} 后台` }, { name: "robots", content: "noindex, nofollow" }];

export const headers: Route.HeadersFunction = () => ({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });

export default function AdminLogin() {
  const { resume, explicit, recheckSession, checkPending, canRecheck, returnTo, message, password, feishu } = useLoaderData<typeof loader>();
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center bg-bg px-4 py-6">
      <div className="w-full max-w-[360px]">
        <h1 className="flex items-center justify-center gap-2">
          <Wordmark size={26} className="text-ink" />
          <span className="text-[15px] font-semibold text-ink-3">后台登录</span>
        </h1>
        <p id="admin-access" className="mt-4 text-center text-[14px] leading-relaxed text-ink-2">
          仅限管理员使用。阅读、检索和收藏无需登录。
        </p>
        {checkPending && (
          <p role="status" className="mt-4 text-center text-[14px] leading-relaxed text-ink-2">
            暂时无法确认登录状态，请
            <a className="inline-flex min-h-11 items-center px-1 text-accent underline" href={`/admin/login?${new URLSearchParams(explicit ? { return: returnTo, reauth: "1" } : { return: returnTo })}`}>重新检查</a>
          </p>
        )}
        {!checkPending && (canRecheck || recheckSession) && (
          <p className="mt-3 text-center text-[14px] text-accent">
            <a href={`/admin/login?${new URLSearchParams(explicit ? { return: returnTo, reauth: "1" } : { return: returnTo })}`} className="inline-flex min-h-11 items-center underline">
              {canRecheck ? "重新检查登录方式" : "检查已有登录"}
            </a>
          </p>
        )}
        {resume ? (
          <section className="card mt-5 p-6" aria-labelledby="resume-admin">
            <h2 id="resume-admin" className="text-[16px] font-semibold text-ink">此浏览器已登录后台</h2>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-2">仅在本人使用的设备上继续。打开登录表单不会退出当前账号。换人使用前，请先退出。</p>
            <a href={resume} className={`${buttonClass("primary", "lg")} mt-4 w-full`}>继续使用后台</a>
            <div className="mt-2 flex flex-wrap justify-between gap-x-3 text-[14px] text-accent">
              <form method="post" action="/api/auth/logout">
                <button type="submit" className="min-h-11 hover:underline">退出登录</button>
              </form>
              <a href={`/admin/login?${new URLSearchParams({ return: returnTo, reauth: "1" })}`} className="inline-flex min-h-11 items-center hover:underline">使用登录表单</a>
            </div>
          </section>
        ) : (
          <form method="post" action="/api/auth/password" className="card mt-5 p-6">
            <input type="hidden" name="return" value={returnTo} />
            {password && (
              <>
                <label htmlFor="password" className="block text-[14px] font-medium text-ink">
                  管理员密码
                </label>
                <p id="password-help" className="mt-1 text-[13px] leading-relaxed text-ink-2">
                  请输入本站单独设置的管理员密码。忘记密码请联系网站负责人。
                </p>
                <input
                  id="password"
                  name="password"
                  type="password"
                  aria-describedby={`admin-access password-help${message ? " login-message" : ""}`}
                  autoComplete="current-password"
                  required
                  autoFocus={!checkPending && !message}
                  className="mt-2 h-11 w-full rounded-full border border-line-strong bg-surface px-4 text-[16px] text-ink outline-none transition-colors focus:border-accent"
                />
              </>
            )}
            {message && (
              <p id="login-message" role="alert" className={password ? "mt-3 text-[13px] leading-relaxed text-hot" : "text-[14px] leading-relaxed text-ink-2"}>
                {message}
              </p>
            )}
            {password && (
              <button type="submit" className={`${buttonClass("primary", "lg")} mt-5 w-full`}>
                登录
              </button>
            )}
            {feishu && (
              <a href={`/api/auth/feishu?${new URLSearchParams(explicit ? { return: returnTo, reauth: "1" } : { return: returnTo })}`} className={`${buttonClass(password ? "secondary" : "primary", "lg")} mt-3 w-full`}>
                用飞书登录
              </a>
            )}
          </form>
        )}
        <p className="mt-3 text-[13px] leading-relaxed text-ink-2">在可信个人设备上，使用同一浏览器配置可保持登录，最长 30 天。访问不会延长有效期。共用设备请用完退出。</p>
        <p className="mt-3 text-center text-[14px] text-accent">
          <a href="/" className="inline-flex min-h-11 items-center hover:underline">
            回到 {SITE.name}
          </a>
        </p>
      </div>
    </main>
  );
}
