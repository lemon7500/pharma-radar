import { FEATURES } from "@aihot/industry/features";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { OAUTH_PROBE_PATHS, resolveRedirect } from "@aihot/contracts/http-policy";
import { securityHeaders } from "@aihot/contracts/security-headers";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { sourceDependentPublicRoute, syncPublicPermissions } from "@aihot/backend/publication/cache-permissions";
import { registerSite } from "./routes/site.ts";
import { registerLeaderboard } from "./routes/leaderboard.ts";
import { registerOg } from "./routes/og.ts";
import { registerAdminAuth } from "./routes/admin-auth.ts";
import { registerAdmin } from "./routes/admin.ts";
import { registerIngest } from "./routes/ingest.ts";
import { registerV1, registerV1Fallbacks } from "./routes/v1.ts";
import { registerMedia } from "./routes/media.ts";
import { registerFeeds } from "./routes/feeds.ts";
import { registerStatic } from "./routes/static.ts";
import { registerMcp } from "./routes/mcp.ts";
import { sendProblem } from "./http/respond.ts";

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL || "info", redact: ["req.headers.authorization", "req.headers.cookie"] },
    // Access logs never record query strings (tokens, actors).
    disableRequestLogging: true,
    trustProxy: true,
    genReqId: () => randomUUID(),
    bodyLimit: 10 * 1024 * 1024,
    routerOptions: { ignoreTrailingSlash: false, maxParamLength: 300 },
  });

  app.addHook("onRequest", async (req) => {
    req.requestId = req.id;
  });

  app.addHook("onRequest", async (_req, reply) => {
    for (const [name, value] of Object.entries(securityHeaders(config.siteUrl.startsWith("https://")))) reply.header(name, value);
  });

  app.addHook("onResponse", async (req, reply) => {
    const path = (req.raw.url ?? "").split("?")[0] ?? "/";
    // The reverse proxy logs every request; the process only notes the slow and the failed.
    const ms = Math.round(reply.elapsedTime);
    if (reply.statusCode >= 500 || (ms >= 1000 && path !== "/api/mcp" && !path.startsWith("/api/img-proxy"))) {
      req.log.warn({ requestId: req.id, method: req.method, route: req.routeOptions.url, status: reply.statusCode, ms }, "request");
    }
  });

  // Central redirect table (shared with the web server).
  app.addHook("onRequest", async (req, reply) => {
    const raw = req.raw.url ?? "/";
    const qi = raw.indexOf("?");
    const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
    const search = qi >= 0 ? raw.slice(qi) : "";
    if (OAUTH_PROBE_PATHS.includes(pathname)) {
      return reply.code(404).header("Cache-Control", "public, max-age=3600").type("application/json").send('{"error":"not_found"}');
    }
    const decision = resolveRedirect(pathname, search);
    if (decision) {
      for (const [k, v] of Object.entries(decision.headers)) reply.header(k, v);
      if (decision.location) return reply.code(decision.status).header("Location", decision.location).send();
      return reply.code(decision.status).type("text/plain; charset=utf-8").send(decision.status === 410 ? "Gone" : "Not found");
    }
  });

  // Run only for matched routes that derive public content from sources. Failures reach
  // the existing 503/no-store error handler, never an old cache or conditional 304.
  app.addHook("preHandler", async (req) => {
    if (sourceDependentPublicRoute(req.method, req.routeOptions.url ?? "")) await syncPublicPermissions();
  });

  app.get("/api/health", async (_req, reply) => {
    const started = Date.now();
    await sql`SELECT 1`;
    return reply.header("Cache-Control", "no-store").send({ ok: true, db: "ok", ms: Date.now() - started, release: process.env.AIHOT_RELEASE ?? "dev" });
  });

  registerSite(app);
  if (FEATURES.leaderboard) registerLeaderboard(app);
  registerOg(app);
  registerAdminAuth(app);
  registerAdmin(app);

  registerIngest(app);
  registerV1(app);
  registerMedia(app);

  registerFeeds(app);
  registerStatic(app);
  registerMcp(app);
  registerV1Fallbacks(app);

  app.setNotFoundHandler((req, reply) => {
    if ((req.raw.url ?? "").startsWith("/api/")) {
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "No such endpoint." });
    }
    return reply.code(404).type("text/plain; charset=utf-8").header("Cache-Control", "public, max-age=60").send("Not found");
  });

  app.setErrorHandler((error, req, reply) => {
    req.log.error({ requestId: req.id, route: req.routeOptions.url, method: req.method }, "unhandled");
    const status = (error as { statusCode?: number } | null)?.statusCode ?? 500;
    if (status === 400 || status === 413 || status === 415) {
      return sendProblem(req, reply, { status: status === 400 ? 400 : status, code: "invalid_request", detail: "The request could not be processed." });
    }
    return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "Temporarily unavailable.", retryAfter: 30 });
  });

  return app;
}
