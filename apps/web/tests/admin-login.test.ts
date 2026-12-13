import assert from "node:assert/strict";
import { test } from "node:test";
import { adminLoginState } from "../app/lib/admin-login.ts";

const normal = { password: true, feishu: false };

test("password and optional Feishu remain available when configured", () => {
  assert.deepEqual(adminLoginState(normal, null), { ...normal, message: null });
  assert.deepEqual(adminLoginState({ ...normal, feishu: true }, null), { password: true, feishu: true, message: null });
});

test("a disabled password points to an available sign-in path only", () => {
  for (const error of [null, "wrong", "too-many", "unset"]) {
    const bothOff = adminLoginState({ password: false, feishu: false }, error);
    assert.equal(bothOff.password, false);
    assert.equal(bothOff.feishu, false);
    assert.match(bothOff.message!, /未启用密码登录.*联系/);
    assert.doesNotMatch(bothOff.message!, /飞书/);
    const sso = adminLoginState({ password: false, feishu: true }, error);
    assert.equal(sso.password, false);
    assert.equal(sso.feishu, true);
    assert.match(sso.message!, /飞书登录/);
  }
});

test("missing or incomplete options preserve fallback without promising availability", () => {
  for (const options of [null, {}, { password: true }]) {
    const state = adminLoginState(options, null);
    assert.equal(state.password, true);
    assert.equal(state.feishu, false);
    assert.match(state.message!, /暂时无法确认/);
  }
});

test("rate limits and unsuccessful attempts give distinct instructions even if options fail", () => {
  for (const options of [normal, null]) {
    assert.match(adminLoginState(options, "too-many").message!, /暂停尝试/);
    assert.match(adminLoginState(options, "wrong").message!, /核对.*管理员密码/);
    assert.match(adminLoginState(options, "unset").message!, /上次尝试.*尚未启用/);
  }
});

test("unexpected error names never become content, including inherited object keys", () => {
  for (const error of ["__proto__", "constructor", "untrusted", "toString", "unset", "wrong", "too-many"]) {
    const message = adminLoginState(normal, error).message;
    assert.equal(typeof message, "string");
    assert(!message!.includes(error));
    assert.doesNotMatch(message!, /ADMIN_PASSWORD|\.env|Render|GitHub|API key|再试一次/iu);
  }
});
