// Admin loaders read /api/admin/* with the visitor's own cookie; the web process holds no session.
import { data, redirectDocument } from "react-router";

const API_BASE = process.env.API_BASE_URL || "http://127.0.0.1:3001";

// The API authenticates every read. Do not forward visitor preferences, OAuth state, or ambiguous sessions.
function sessionCookie(request: Request): string | null {
  const cookies = (request.headers.get("cookie") ?? "").split(";").map(p => p.trim())
    .filter(p => p.split("=", 1)[0]?.trim() === "aihot_admin");
  return cookies.length === 1 && /^aihot_admin=[A-Za-z0-9_-]{43}$/.test(cookies[0]!) ? cookies[0]! : null;
}

// The public login page needs only a yes/no result. Never forward unrelated cookies or follow a redirect.
export async function adminSessionHint(request: Request): Promise<"resume" | "login" | "unknown"> {
  const cookie = sessionCookie(request);
  if (!cookie) return "login";
  try {
    const check = new URL("/api/auth/check", API_BASE);
    if (check.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(check.hostname) || check.username || check.password) return "unknown";
    const res = await fetch(check, {
      method: "GET", headers: { cookie }, cache: "no-store", redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(2500)]),
    });
    if (res.body) await res.body.cancel().catch(() => {});
    if (request.signal.aborted || res.redirected || res.headers.has("location")) return "unknown";
    if (res.status === 204) return "resume";
    return res.status === 401 ? "login" : "unknown";
  } catch {
    return "unknown";
  }
}

export function loginTarget(url: URL): string {
  // Feedback searches can include an email address or part of a private message.
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return "/admin"; }
  if (path.toLowerCase().endsWith("/_.data")) path = path.slice(0, -"/_.data".length);
  if (!/^\/admin\/feedback\/*(?:\.data)?\/*$/i.test(path)) {
    // A router revalidation requests data, but login must return to an HTML page.
    if (!url.pathname.endsWith(".data")) return url.pathname + url.search;
    const destination = new URL(url);
    // React Router uses /_.data for a trailing slash, e.g. /admin/runs/_.data.
    const suffix = url.pathname.endsWith("/_.data") ? "/_.data" : ".data";
    destination.pathname = url.pathname.slice(0, -suffix.length);
    destination.searchParams.delete("_routes");
    return destination.pathname + destination.search;
  }

  return feedbackTarget(url);
}

export function feedbackTarget(url: URL): string {
  const params = new URLSearchParams();
  const status = url.searchParams.get("status");
  const page = url.searchParams.get("page");
  if (status && /^(new|triaged|replied|resolved|spam)$/.test(status)) params.set("status", status);
  if (!url.searchParams.has("q") && page && /^[1-9]\d{0,5}$/.test(page)) params.set("page", page);
  return params.size ? `/admin/feedback?${params}` : "/admin/feedback";
}

export async function adminGet<T>(request: Request, path: string): Promise<T> {
  const cookie = sessionCookie(request);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      headers: { accept: "application/json", ...(cookie ? { cookie } : {}) },
      cache: "no-store", redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
    });
  } catch {
    if (request.signal.aborted) throw request.signal.reason;
    throw data({ message: "admin_read_failed" }, { status: 503 });
  }
  if (!res.ok) await res.body?.cancel().catch(() => {});
  if (res.status === 401) {
    const url = new URL(request.url);
    // A client-side redirect leaves the previous admin document and its embedded data in place.
    throw redirectDocument(`/admin/login?${new URLSearchParams({ return: loginTarget(url) })}`);
  }
  if (!res.ok) {
    // Router errors are serialized into the document and navigation responses.
    // Leave upstream details out of both, even if no component displays them.
    throw data({ message: res.status === 404 ? "not_found" : "admin_read_failed" }, { status: res.status >= 400 && res.status < 500 ? res.status : 503 });
  }
  try {
    return (await res.json()) as T;
  } catch {
    if (request.signal.aborted) throw request.signal.reason;
    throw data({ message: "admin_read_failed" }, { status: 503 });
  }
}
