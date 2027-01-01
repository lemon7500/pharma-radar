// 站点身份和读者看得到的文案。换成你的行业时，先改这个文件。
// 网页和后端都读它；改完重新构建（docker compose up --build）即可生效。
// 域名不在这里：部署时用环境变量 SITE_URL 设置。

export const SITE = {
  /** 站名：导航、页面标题、分享图、RSS、MCP、后台都用它。 */
  name: "Pharma Radar",
  /**
   * 行业词：拼进默认说法里，比如“AI 日报”“AI 动态”。
   * 改成“法律”“HR”“黄金”之类，页面上就会变成“法律日报”“法律动态”。
   */
  subject: "药研",
  /** 首页的完整标题（浏览器标签、搜索结果）。 */
  homeTitle: "Pharma Radar — 药学研究阅读索引",
  /** 一句话介绍：搜索引擎、分享卡片、RSS、llms.txt 会用。 */
  description: "面向药学学生与研究者，追踪中药与天然产物、AI 药物研发和现代药学，提供有来源依据的研究导读、资料库与研究简报。",
  /** 首页左上角和侧边栏下面的一行小字。 */
  tagline: "从天然产物到 AI 制药",
  /** 界面语言（HTML lang、og:locale）。 */
  locale: "zh-CN",
  /** 默认域名，只在没设置 SITE_URL 时使用。 */
  defaultUrl: "http://localhost:3000",
  /**
   * MCP 工具名的前缀（小写字母、数字、下划线），工具会叫 myhot_get_latest、myhot_search……
   * 已经有人接入后就不要再改。
   */
  mcpPrefix: "pharma_radar",
  /** 隐私说明第 2 节。反馈和附件仅在本站后台处理，运维告警开关不改变此设置。 */
  allowFeedbackForwarding: false,
  /** 对外联系邮箱（选填）：使用规则、llms.txt、响应头里会写。 */
  contactEmail: "Lemon7500@163.com" as string | null,
  /** 页脚的一行小字（选填）。 */
  footerNote: "研究动态与阅读索引 · 重要结论请核对原文",
  /** 中国大陆网站的 ICP 备案号（选填），填了就显示在页脚并链接到工信部备案系统。 */
  icp: null as string | null,
  /** 结构化数据里的网站运营者（搜索引擎用）。 */
  organization: {
    name: "Pharma Radar",
    /** 创始人（选填）：{ name, url, description }。 */
    founder: { name: "Lemon" } as null | { name: string; url?: string; description?: string },
  },
  /** 抓取信源时报上的名字（User-Agent 里用），不要冒用别的站。 */
  crawlerName: "PharmaRadarBot",
} as const;

/** 关于页的文案。数字（信源数、收录数、精选数、日报期数）来自站内实时统计，不用写在这里。 */
export const ABOUT = {
  kicker: `关于 ${SITE.name}`,
  /** 大标题：第一行正常颜色，第二行强调色。 */
  headline: ["从草木到算法，", "追踪有证据的药物研发进展。"] as [string, string],
  lead: `${SITE.name} 面向药学学生与研究者，持续整理期刊和研究数据库中的药学资料。通过中文导读了解研究问题和证据范围，再回到原文核对。匿名阅读，无需注册。`,
  /** 信源河动画下面的四个环节。 */
  steps: {
    collect: "按信源设定的间隔检查更新。中药与天然产物、AI 药物研发分别设置检索词，抓取失败时会延后重试。",
    store: "整理文献题名、来源和发表日期，识别重复资料。同一研究的相关报道可以在研究热点中查看。",
    select: "结合药学相关性和材料依据筛选资料。模型辅助整理中文导读，研究方法和结论请以原文为准。",
    publish: "整理日报、周报和月报，通过网页、RSS、API 与 MCP 提供摘要和原文链接。",
  },
  /**
   * 作者块（选填），null 就不显示。
   * avatarSourceId：一个 X 账号信源的 id，头像取它的（选填）。
   * 二维码在后台“设置”里上传，或者放进 industry/brand/contact/；没有二维码就不显示那张卡片。
   */
  maker: null as null | {
    name: string;
    greeting: string[];
    avatarSourceId?: string | null;
    wechat?: { title: string; note: string };
    feishu?: { title: string; note: string };
  },
  /** 页面底部的版权与下架说明（结尾会接“反馈页”的链接）。 */
  copyright: `${SITE.name} 是聚合摘要和阅读索引，原文版权归各来源所有。如果你是来源方，希望更正、下架或调整展示方式，可以通过`,
} as const;

export const TOPIC_PAGE = {
  title: "持续追踪研究方向",
  description: "按研究方向、机构与资料类型追踪中药、天然产物、AI 制药和药学进展。",
  groups: [
    { key: "company", name: "机构与企业", blurb: "按研究机构和制药企业追踪具体进展" },
    { key: "field", name: "研究方向", blurb: "中药、天然产物、AI 制药、药理、制剂与临床" },
    { key: "genre", name: "资料与证据", blurb: "政策监管、原始研究、综述与研发工具" },
  ],
} as const;

/** “AI 日报”这类说法：行业词和名词之间，英文词加空格，中文词不加。 */
export function withSubject(noun: string): string {
  return /[A-Za-z0-9]$/.test(SITE.subject) ? `${SITE.subject} ${noun}` : `${SITE.subject}${noun}`;
}
