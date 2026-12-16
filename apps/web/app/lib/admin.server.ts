// Admin loaders read /api/admin/* with the visitor's own cookie; the web process holds no session.
import { data, redirect } from "react-router";

const API_BASE = process.env.API_BASE_URL || "http://127.0.0.1:3001";

export async function adminGet<T>(request: Request, path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { accept: "application/json", cookie: request.headers.get("cookie") ?? "", "user-agent": request.headers.get("user-agent") ?? "" },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
  });
  if (res.status === 401) {
    const url = new URL(request.url);
    throw redirect(`/admin/login?${new URLSearchParams({ return: url.pathname + url.search })}`);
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
