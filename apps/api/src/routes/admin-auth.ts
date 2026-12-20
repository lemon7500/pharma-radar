// Admin sign-in and the /api/admin guard. Public routes never read the session.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "@aihot/backend/config";
import {
  completeLogin,
  cookie,
  endAllSessions,
  endSession,
  feishuLoginConfigured,
  LoginRejected,
  loginRedirect,
  parseCookies,
  passwordLogin,
  safeReturn,
  SESSION_COOKIE,
  SESSION_DAYS,
  sessionPrincipal,
  STATE_COOKIE,
  type AdminPrincipal,
} from "@aihot/backend/admin/auth";
import { requestIdOf, sendProblem } from "../http/respond.ts";

/** Cookies are Secure whenever the site is served over HTTPS. */
const secure = () => config.siteUrl.startsWith("https://");

/**
 * Ten admitted attempts per client / 15 minutes, plus a bounded burst limit. Already rejected
 * clients cannot consume other clients' allowance. A global burst pauses for 30 seconds; rejected
 * requests cannot prolong that pause. All stored timestamp arrays and the client map are bounded.
 */
export function createPasswordAttemptLimiter(): (ip: string, now?: number) => number | null {
  const clientWindow = 15 * 60_000;
  const clients = new Map<string, number[]>();
  let globalAttempts: number[] = [];
  let cooldownUntil = 0;
  let pruneAfter = 0;
  return (ip, now = Date.now()) => {
    if (now >= pruneAfter) {
      for (const [key, times] of clients) if (now - times[times.length - 1]! >= clientWindow) clients.delete(key);
      pruneAfter = now + 60_000;
    }
    const recent = (clients.get(ip) ?? []).filter((time) => now - time < clientWindow);
    if (recent.length >= 10) return Math.max(1, Math.ceil((recent[0]! + clientWindow - now) / 1000));
    if (now < cooldownUntil) return Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
    globalAttempts = globalAttempts.filter((time) => now - time < 60_000);
    if (globalAttempts.length >= 50) {
      cooldownUntil = now + 30_000;
      globalAttempts = [];
      return 30;
    }
    recent.push(now);
    // Refresh insertion order only for admitted attempts, preserving other clients' limits.
    clients.delete(ip);
    if (clients.size >= 5000) clients.delete(clients.keys().next().value!);
    clients.set(ip, recent);
    globalAttempts.push(now);
    return null;
  };
}

const loginPage = (returnTo: string, error?: string) => `/admin/login?${new URLSearchParams({ return: safeReturn(returnTo), ...(error ? { error } : {}) })}`;

export type AdminHandler = (req: FastifyRequest, reply: FastifyReply, admin: AdminPrincipal) => Promise<unknown>;

/** Guard for /api/admin/*: a live session (or the development stand-in); writes need the CSRF token. */
export function adminHandler(fn: AdminHandler) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    const admin = await sessionPrincipal(req.headers.cookie);
    if (!admin) return sendProblem(req, reply, { status: 401, code: "unauthorized", detail: "Sign in to the admin first." });
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-csrf-token"] !== admin.csrf) {
      return sendProblem(req, reply, { status: 403, code: "forbidden", detail: "Missing or stale CSRF token." });
    }
    try {
      return await fn(req, reply, admin);
    } catch (error) {
      // Parser and schema exceptions may include excerpts of the submitted input.
      if (error instanceof SyntaxError || (error as Error | null)?.name === "ZodError") {
        return sendProblem(req, reply, { status: 400, code: "invalid_request", detail: "请求格式有误，请检查填写内容。" });
      }
      if ((error as { statusCode?: number } | null)?.statusCode === 400) {
        return sendProblem(req, reply, { status: 400, code: "invalid_request", detail: String((error as Error).message).slice(0, 300) });
      }
      if ((error as { code?: string } | null)?.code === "conflict") return sendProblem(req, reply, { status: 409, code: "conflict", detail: (error as Error).message });
      const requestId = requestIdOf(req);
      req.log.error({ requestId, route: req.routeOptions.url, method: req.method }, "admin api error");
      return sendProblem(req, reply, { status: 500, code: "internal_error", detail: `操作结果未确认，请刷新核对后再决定是否重试。请求编号 ${requestId}` });
    }
  };
}

export function registerAdminAuth(app: FastifyInstance) {
  const attemptDelay = createPasswordAttemptLimiter();
  // The sign-in form posts as a plain HTML form.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16 * 1024 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  // The web admin sends a signed-out visitor here with ?return=; the sign-in page lives in the web app.
  app.get("/api/auth/login", async (req, reply) => {
    const returnTo = String((req.query as Record<string, string>).return ?? "/admin");
    return reply.header("Cache-Control", "no-store").redirect(loginPage(returnTo), 302);
  });

  app.get("/api/auth/options", async (_req, reply) => reply.header("Cache-Control", "no-store").send({ password: !!config.adminPassword, feishu: feishuLoginConfigured() }));

  app.post("/api/auth/password", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string>;
    const returnTo = String(b.return ?? "/admin");
    reply.header("Cache-Control", "no-store");
    const delay = attemptDelay(String(req.ip));
    if (delay !== null) return reply.header("Retry-After", delay).redirect(loginPage(returnTo, "too-many"), 303);
    try {
      const { token, returnTo: target } = await passwordLogin(String(b.password ?? ""), returnTo, req.headers["user-agent"]);
      reply.header("Set-Cookie", cookie(SESSION_COOKIE, token, SESSION_DAYS * 86400, secure()));
      return reply.redirect(target, 303);
    } catch (error) {
      if (!(error instanceof LoginRejected)) req.log.error({ requestId: requestIdOf(req), route: req.routeOptions.url, method: req.method }, "admin login failed");
      return reply.redirect(loginPage(returnTo, error instanceof LoginRejected && /ADMIN_PASSWORD/.test(error.message) ? "unset" : "wrong"), 303);
    }
  });

  // Optional Feishu sign-in (FEISHU_LOGIN_APP_ID / FEISHU_LOGIN_APP_SECRET and an allowlist).
  app.get("/api/auth/feishu", async (req, reply) => {
    const returnTo = String((req.query as Record<string, string>).return ?? "/admin");
    if (!feishuLoginConfigured()) return reply.redirect(loginPage(returnTo), 302);
    const { url, stateCookie } = loginRedirect(returnTo);
    reply.header("Set-Cookie", cookie(STATE_COOKIE, stateCookie, 600, secure())).header("Cache-Control", "no-store");
    return reply.redirect(url, 302);
  });

  // The callback registered in the Feishu open platform: the state cookie comes back here.
  app.get("/api/auth/callback", async (req, reply) => {
    const q = req.query as Record<string, string>;
    reply.header("Cache-Control", "no-store");
    try {
      const { token, returnTo } = await completeLogin(String(q.code ?? ""), String(q.state ?? ""), parseCookies(req.headers.cookie)[STATE_COOKIE], req.headers["user-agent"]);
      reply.header("Set-Cookie", [cookie(SESSION_COOKIE, token, SESSION_DAYS * 86400, secure()), cookie(STATE_COOKIE, "", 0, secure())]);
      return reply.redirect(returnTo, 302);
    } catch (error) {
      const message = error instanceof LoginRejected ? error.message : "登录失败，请稍后再试";
      if (!(error instanceof LoginRejected)) req.log.error({ requestId: requestIdOf(req), route: req.routeOptions.url, method: req.method }, "admin login failed");
      return reply.code(403).type("text/html; charset=utf-8").send(`<!doctype html><meta charset="utf-8"><title>登录失败</title><p style="font:16px system-ui;padding:40px">${message}。<a href="/admin/login">重新登录</a></p>`);
    }
  });

  // For a reverse proxy that guards /admin itself (auth_request): 204 with a live session, else 401.
  // Only the session cookie counts here, never the development stand-in.
  app.get("/api/auth/check", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const admin = await sessionPrincipal(req.headers.cookie);
    return reply.code(admin && !admin.dev ? 204 : 401).send();
  });

  app.post("/api/auth/logout", async (req, reply) => {
    await endSession(req.headers.cookie);
    reply.header("Set-Cookie", cookie(SESSION_COOKIE, "", 0, secure())).header("Cache-Control", "no-store");
    return reply.redirect("/", 303);
  });

  app.post("/api/admin/sessions/logout-all", adminHandler(async (_req, reply, admin) => {
    const revoked = await endAllSessions(admin);
    return reply.header("Set-Cookie", cookie(SESSION_COOKIE, "", 0, secure())).send({ revoked });
  }));

  app.get("/api/admin/me", adminHandler(async (_req, _reply, admin) => ({ name: admin.name, csrf: admin.csrf, dev: admin.dev })));
}
