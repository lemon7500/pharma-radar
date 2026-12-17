import { SITE } from "@aihot/industry/site";
import { Form, Link, useNavigate, useSearchParams } from "react-router";
import type { Route } from "./+types/sources";
import { adminGet } from "../../lib/admin.server";
import { scheduleNote, sourceIssue, sourceTimes } from "../../features/admin/source-health";
import { num } from "../../features/admin/format";
import { HEALTH_LABEL, KIND_LABEL, MODE_LABEL } from "../../features/admin/labels";
import { AdminPage, Badge, ButtonLink, Card, Dot, Empty, FilterChips, healthTone, Input, Pager, Select, Stat } from "../../features/admin/ui";

interface SourceRow {
  id: string;
  name: string;
  kind: string;
  tier: string;
  participation_mode: string;
  enabled: boolean;
  health: string;
  fail_count: number;
  interval_minutes: number;
  last_ok_at: string | null;
  last_fetch_at: string | null;
  last_error: string | null;
  first_party: boolean;
  next_fetch_at: string | null;
  items_7d: number;
  selected_30d: number;
}

interface SourcesData {
  page: number;
  rows: SourceRow[];
  totals: { total: number; enabled: number; failing: number; degraded: number };
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const data = await adminGet<SourcesData>(request, `/api/admin/sources${url.search}`);
  return { ...data, rows: data.rows.map((r) => ({ ...r, last_error: sourceIssue(r.last_error) })) };
}

export const meta: Route.MetaFunction = () => [{ title: `信源 · ${SITE.name} 后台` }];

export default function Sources({ loaderData }: Route.ComponentProps) {
  const { rows, totals, page } = loaderData;
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  return (
    <AdminPage
      title="信源"
      subtitle="启用中的异常信源排在前面。选择信源可查看采集记录和设置。"
      actions={<ButtonLink to="/admin/sources/new" tone="primary">新建信源</ButtonLink>}
    >
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="全部" value={num(totals.total)} />
        <Stat label="启用" value={num(totals.enabled)} />
        <Stat label="失败" value={num(totals.failing)} tone={totals.failing ? "bad" : "ok"} />
        <Stat label="不稳定" value={num(totals.degraded)} tone={totals.degraded ? "warn" : undefined} />
      </div>
      <Card pad={false}>
        <div className="flex flex-col gap-3 border-b border-line p-3 lg:flex-row lg:items-center lg:justify-between">
          <Form method="get" className="flex w-full max-w-md gap-2" preventScrollReset>
            {["kind", "health", "mode"].map((k) => sp.get(k) && <input key={k} type="hidden" name={k} value={sp.get(k)!} />)}
            <Input name="q" defaultValue={sp.get("q") ?? ""} placeholder="名称、ID 或地址" aria-label="搜索信源" />
          </Form>
          <div className="flex flex-wrap items-center gap-3">
            <FilterChips param="health" options={[{ value: "", label: "全部" }, { value: "failing", label: "失败" }, { value: "degraded", label: "不稳定" }, { value: "paused", label: "暂停" }]} />
            <Select
              aria-label="类型"
              className="!w-auto"
              value={sp.get("kind") ?? ""}
              onChange={(e) => {
                const next = new URLSearchParams(sp);
                if (e.target.value) next.set("kind", e.target.value);
                else next.delete("kind");
                next.delete("page");
                navigate(`?${next}`, { preventScrollReset: true });
              }}
            >
              <option value="">全部类型</option>
              {Object.entries(KIND_LABEL).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </Select>
          </div>
        </div>
        <p className="border-b border-line px-4 py-3 text-[12.5px] leading-relaxed text-ink-3">{scheduleNote}</p>
        {rows.length === 0 && <Empty>暂无数据</Empty>}
        <ul className="divide-y divide-line">
          {rows.map((r) => (
            <li key={r.id}>
              <Link
                to={`/admin/sources/${encodeURIComponent(r.id)}`}
                className="grid min-w-0 gap-3 p-4 text-[13px] text-ink-2 hover:bg-bg-sunk/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-6"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="font-semibold break-all text-ink">{r.name}</span>
                    <span className="inline-flex items-center gap-1.5">
                      <Dot tone={r.enabled ? healthTone(r.health) : "muted"} />
                      {r.enabled ? HEALTH_LABEL[r.health] ?? r.health : "已暂停"}
                    </span>
                    {r.fail_count > 0 && <span className="text-hot">连续失败 {r.fail_count} 次</span>}
                  </div>
                  {r.last_error && <p className="mt-1.5 leading-relaxed text-hot">最近记录 · {r.last_error}</p>}
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11.5px] break-all text-ink-3">{r.id}</span>
                    <Badge>{KIND_LABEL[r.kind] ?? r.kind}</Badge>
                    <Badge tone={r.participation_mode === "editorial" ? "accent" : "muted"}>{MODE_LABEL[r.participation_mode] ?? r.participation_mode}</Badge>
                    <Badge tone="info">{r.tier.replace("_", ".")}</Badge>
                    {r.first_party && <Badge tone="ok">一手</Badge>}
                  </div>
                  <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
                    基础间隔 {r.interval_minutes} 分钟 · 7 天条目 {num(r.items_7d)} · 30 天精选 {num(r.selected_30d)}
                  </p>
                </div>
                <dl className="grid content-center gap-1.5">
                  {sourceTimes(r).map(([label, value]) => (
                    <div key={label} className="flex flex-wrap justify-between gap-x-4">
                      <dt className="text-ink-3">{label}</dt>
                      <dd className="num">{value}</dd>
                    </div>
                  ))}
                </dl>
              </Link>
            </li>
          ))}
        </ul>
      </Card>
      <Pager page={page} hasMore={rows.length === 100} />
    </AdminPage>
  );
}
