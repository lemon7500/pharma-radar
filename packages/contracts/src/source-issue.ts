// Both the admin API and server loaders must exclude URLs, bodies and other
// arbitrary provider text. The runs loader may also receive an already filtered label.
const phases = new Set([
  "重试前核对失败", "采集状态已变，已取消重试",
  "预算等待", "已保存的检索进度异常，保留原进度", "配置检查失败", "准备检索失败",
  "整理候选资料失败", "入库与排队失败", "保存采集进度失败", "记录采集结果失败",
]);

const failures = new Set([
  "缺少完整的已读记录，保留原进度",
  "续页标记前后有空白，保留原进度", "窗口计数不一致，保留原进度", "窗口末页标记异常，保留原进度", "同一窗口重复记录，保留原进度",
  "空页命中数下降，保留原进度", "复取空页与上次不一致", "复取续页标记异常", "复取记录与窗口不符",
  "响应格式异常", "响应缺少结果列表", "文献字段映射失败", "命中数异常", "返回页与请求不符", "缺少续页标记",
  "未读完却返回空页", "续页标记类型异常", "续页标记为空白", "续页标记指向起点",
  "续页标记未变化", "续页标记回到已读位置", "地址校验超时", "收到响应头前超时",
  "重定向处理超时", "读取响应超时", "请求超时", "请求取消", "连接超时", "等待响应头超时",
  "域名解析失败", "连接中断", "请求失败",
]);

const provider = "Europe PMC · ";
const requests = [
  "第 1 次请求（最新页）· ",
  "第 2 次请求（最新页重试）· ",
  "第 2 次请求（固定窗口）· ",
  "第 3 次请求（固定窗口）· ",
];

export function sourceIssue(error: string | null, allowLabel = false): string | null {
  if (!error) return null;
  if (error === "The operation was aborted due to timeout" || error === "Request timed out") return "请求超时";
  if (allowLabel && error === "请求超时") return error;
  if (error.startsWith(provider) || allowLabel) {
    const detail = error.startsWith(provider) ? error.slice(provider.length) : error;
    if (phases.has(detail)) return detail;
    for (const label of requests) {
      if (!detail.startsWith(label)) continue;
      const cause = detail.slice(label.length);
      if (failures.has(cause) || /^HTTP [1-5][0-9]{2}$/.test(cause)) return label + cause;
    }
  }
  return "其他采集异常（原文已隐藏）";
}
