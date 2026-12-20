import assert from "node:assert/strict";
import { test } from "node:test";
import { loadOr404 } from "../app/lib/api.server.ts";
import { adminGet } from "../app/lib/admin.server.ts";

test("public and admin loaders forward cancellation without turning it into a 503", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const signal = init?.signal;
    assert(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    for (const load of [
      (signal: AbortSignal) => loadOr404("/api/site/items/example", { signal }),
      (signal: AbortSignal) => adminGet(new Request("http://local/admin/realtime", { signal }), "/api/admin/dashboard/realtime"),
    ]) {
      const controller = new AbortController();
      const pending = load(controller.signal);
      controller.abort();
      await assert.rejects(pending, (error: unknown) => error === controller.signal.reason);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("expired admin reads replace the document and omit feedback searches from the login destination", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 401 });
  try {
    const origin = "http://local";
    for (const [path, target] of [
      ["/admin/feedback?q=private&status=resolved&page=3", "/admin/feedback?status=resolved"],
      ["/admin/feedback/?status=triaged&page=2", "/admin/feedback?status=triaged&page=2"],
      ["/ADMIN/%66eedback/?status=private&page=invalid&other=private", "/admin/feedback"],
      ["/admin/feedback?%71=one&q=two&page=3&extra=value", "/admin/feedback"],
      ["/admin/feedback.data?status=resolved&q=private&page=2", "/admin/feedback?status=resolved"],
      ["/admin/feedback/.data?status=spam&page=12&_routes=admin", "/admin/feedback?status=spam&page=12"],
      ["/admin/runs.data?_routes=routes%2Fadmin%2Fruns&page=2", "/admin/runs?page=2"],
      ["/admin/runs?page=2", "/admin/runs?page=2"],
    ]) {
      await assert.rejects(adminGet(new Request(origin + path), "/api/admin/me"), (response: unknown) => {
        assert(response instanceof Response);
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("X-Remix-Reload-Document"), "true");
        assert.equal(response.headers.get("Location"), "/admin/login?" + new URLSearchParams({ return: target }));
        return true;
      });
    }
  } finally {
    globalThis.fetch = original;
  }
});
