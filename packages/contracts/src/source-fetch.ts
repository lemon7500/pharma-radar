// The runs overview gets an allowlist, never the original fetch error, URL,
// cursor, or provider detail. Absence is distinct from a completed empty run.
type Counts = { found: number; added: number };
type Outcome =
  | { state: "unfinished" | "skipped" | "budget" | "failed" | "unverified" }
  | { state: "partial"; counts: Counts }
  | { state: "ok"; counts: Counts; pending: boolean };

export type SourceFetch = { startedAt: string | null; finishedAt: string | null } & Outcome;

// Only the parser of an actual empty response can provide this evidence.
// It is independent of today's source config and cannot prove a replay.
export type EmptyPath = {
  profile: "standard" | "legacy" | "other";
  position: "start" | "latest" | "boundary" | "saved";
};

export function checkEmptyPath(input: unknown, run: SourceFetch | null | undefined,
  issue: string | null, saved: unknown): EmptyPath | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 2
    || !Object.hasOwn(input, "profile") || !Object.hasOwn(input, "position") || saved != null
    || issue !== "第 2 次请求（固定窗口）· 未读完却返回空页"
    || (run?.state !== "failed" && run?.state !== "partial")) return;
  const { profile, position } = input as Record<string, unknown>;
  if ((profile !== "standard" && profile !== "legacy" && profile !== "other")
    || (position !== "start" && position !== "latest" && position !== "boundary" && position !== "saved")) return;
  // A recognized, genuinely unfinished saved search uses savedEmpty instead.
  if (position === "saved" && profile !== "other") return;
  if (run.state === "partial" && (position !== "saved" || run.counts.found < 1 || run.counts.found > 15)) return;
  return { profile, position };
}

export type EmptyPageCheck = {
  total: "decreased" | "unchanged" | "increased";
  echo: "matched" | "incomplete";
  token: "absent" | "present";
  eligibleLatest: number | null;
  replay: "none" | "requested" | "empty-again";
};

// Match the original empty response to this failed fetch. A third request can
// also follow a retry of page one, so the ordinal alone never implies a replay.
export function emptyPageCheck(input: unknown, run: SourceFetch | null | undefined, issue: string | null): EmptyPageCheck | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 5
    || (run?.state !== "failed" && run?.state !== "partial") || typeof issue !== "string") return;
  if (!["total", "echo", "token", "eligibleLatest", "replay"].every(key => Object.hasOwn(input, key))) return;
  const { total, echo, token, eligibleLatest: n, replay } = input as Record<string, unknown>;
  if ((total !== "decreased" && total !== "unchanged" && total !== "increased")
    || (echo !== "matched" && echo !== "incomplete") || (token !== "absent" && token !== "present")
    || (replay !== "none" && replay !== "requested" && replay !== "empty-again")) return;
  const third = "第 3 次请求（固定窗口）· ";
  if (!issue.startsWith("第 2 次请求（固定窗口）· ") && !issue.startsWith(third)) return;
  const cause = issue.slice(third.length);
  if (total === "decreased") {
    if (cause !== "空页命中数下降，保留原进度" || replay !== "none" || n !== null || run.state !== "failed") return;
  } else {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 15) return;
    if (replay !== "none" && (!issue.startsWith(third) || echo !== "matched" || token !== "absent")) return;
    if (replay === "requested") {
      // The recheck started. An exception or a conflicting response does not confirm a second empty page.
      if (run.state !== "failed") return;
      // This specific rejection follows validation of nonempty records and both totals.
      const historyMissing = total === "unchanged" && cause === "缺少完整的已读记录，保留原进度";
      if (!historyMissing && !["复取空页与上次不一致", "复取续页标记异常", "复取记录与窗口不符",
        "窗口计数不一致，保留原进度", "返回页与请求不符", "收到响应头前超时", "读取响应超时", "请求超时",
        "连接超时", "HTTP 503", "请求失败"].includes(cause)) return;
    } else {
      if (cause !== "未读完却返回空页") return;
      if (run.state === "partial" && (n < 1 || run.counts.found !== n || echo !== "matched" || token !== "absent"
        || (replay === "none" && total !== "unchanged"))) return;
    }
  }
  return { total, echo, token, eligibleLatest: n, replay };
}
