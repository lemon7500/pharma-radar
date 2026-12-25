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

test("admin page loads send only a single well-formed session to the API and never follow redirects", async () => {
  const original = globalThis.fetch;
  const session = "aihot_admin=" + "-_".repeat(21) + "A";
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, init });
    return Response.json({ ok: true });
  };
  try {
    for (const [cookie, expected] of [
      ["other=discard; " + session + "; state=discard", session],
      ["other=%ZZ; " + session, session],
      ["", null], ["other=discard", null], ["other_" + session, null],
      [session + "; " + session, null], ["aihot_admin =invalid; " + session, null],
      ["aihot_admin=%ZZ", null], [session.slice(0, -1), null], [session + "A", null],
    ] as const) {
      const req = new Request("http://local/admin/runs", {
        headers: { cookie, authorization: "unrelated", "user-agent": "visitor", "x-private": "discard" },
      });
      const n = calls.length;
      assert.deepEqual(await adminGet(req, "/api/admin/runs"), { ok: true });
      assert.equal(calls.length, n + 1);
      const { path, init } = calls[n]!;
      assert.equal(path, "/api/admin/runs");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("cookie"), expected);
      assert.equal(headers.get("accept"), "application/json");
      assert.deepEqual([...headers.keys()], expected ? ["accept", "cookie"] : ["accept"]);
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
    }
  } finally { globalThis.fetch = original; }
});

test("admin reads discard failed response bodies and keep transport details out of route errors", async () => {
  const original = globalThis.fetch;
  const req = new Request("http://local/admin/runs");
  try {
    for (const status of [null, 301, 307, 401, 403, 404, 429, 500, 503, 200]) {
      let cancelled = false;
      globalThis.fetch = async () => {
        if (!status) throw new TypeError("internal-fixture");
        if (status === 200) return new Response("internal-fixture");
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status });
      };
      await assert.rejects(adminGet(req, "/api/admin/runs"), (error: unknown) => {
        if (status === 401) return error instanceof Response && error.status === 302;
        const expected = status && status >= 400 && status < 500 ? status : 503;
        assert.deepEqual((error as { data: unknown }).data, { message: status === 404 ? "not_found" : "admin_read_failed" });
        assert.equal((error as { init: ResponseInit }).init.status, expected);
        assert.doesNotMatch(JSON.stringify(error), /internal-fixture/);
        return true;
      });
      assert.equal(cancelled, !!status && status !== 200);
    }
  } finally { globalThis.fetch = original; }
});

test("cancellation while reading an admin response preserves the caller's reason", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const reason = new DOMException("navigation", "AbortError");
  globalThis.fetch = async () => {
    const response = Response.json({});
    response.json = async () => {
      controller.abort(reason);
      throw new TypeError("internal-fixture");
    };
    return response;
  };
  try {
    const req = new Request("http://local/admin/sources", { signal: controller.signal });
    await assert.rejects(adminGet(req, "/api/admin/sources"), (error: unknown) => error === reason);
  } finally { globalThis.fetch = original; }
});
