// Admin loaders read /api/admin/* with the visitor's own cookie; the web process holds no session.
import { data, redirectDocument } from "react-router";

const API_BASE = process.env.API_BASE_URL || "http://127.0.0.1:3001";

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
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { accept: "application/json", cookie: request.headers.get("cookie") ?? "", "user-agent": request.headers.get("user-agent") ?? "" },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
  });
  if (res.status === 401) {
    const url = new URL(request.url);
    // A client-side redirect leaves the previous admin document and its embedded data in place.
    throw redirectDocument(`/admin/login?${new URLSearchParams({ return: loginTarget(url) })}`);
  }
  if (!res.ok) {
    // Router errors are serialized into the document and navigation responses.
    // Leave upstream details out of both, even if no component displays them.
    await res.body?.cancel().catch(() => {});
    throw data({ message: res.status === 404 ? "not_found" : "admin_read_failed" }, { status: res.status >= 500 ? 503 : res.status });
  }
  try {
    return (await res.json()) as T;
  } catch (error) {
    if (request.signal.aborted) throw error;
    throw data({ message: "admin_read_failed" }, { status: 503 });
  }
}
