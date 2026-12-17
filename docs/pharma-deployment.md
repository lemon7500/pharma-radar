# 药研雷达：免费部署方案

GitHub 定时采集的独立触发与验收见 [Cloudflare 调度说明](independent-scheduler.md)，继续沿用本方案的 Render、Supabase 和模型预算。

站名：药研雷达；项目和仓库标识：`pharma-radar`。面向中药与天然产物、AI 药物发现、药理和制剂、临床及监管动态。网站已上线：[pharma-radar.onrender.com](https://pharma-radar.onrender.com)，[管理登录](https://pharma-radar.onrender.com/admin/login)，[公开源码](https://github.com/lemon7500/pharma-radar)。Supabase 免费项目、私有存储、DeepSeek、GitHub Secrets 均已配置；小时采集和每日加密备份已启用。

## 资源组合

| 资源 | 用途 | 免费方案及限制 |
| --- | --- | --- |
| Render Free Web Service | 一个服务内运行网页和 API；自动 HTTPS | 512 MB 内存，工作区每月 750 小时；15 分钟无访问休眠，唤醒约一分钟；文件系统不持久；异常高出站流量可能暂停 |
| Supabase Free | PostgreSQL、私有截图和联系二维码、加密备份 | 数据库 500 MB，文件存储 1 GB；5 GB 出站及 5 GB 缓存出站；免费项目无自动备份，连续一周无活动可能暂停 |
| GitHub 公开仓库 + 标准 Linux Actions | 按小时采集、模型分析、日报和每日加密备份 | 标准公开仓库运行器免费；定时任务可能延迟或丢弃，公开仓库 60 天无仓库活动可能停用定时任务 |

核对日期：2026-10-01。依据：[Render 免费服务](https://render.com/docs/free)、[Render 定价](https://render.com/pricing)、[Supabase 定价](https://supabase.com/pricing)、[GitHub Actions 计费](https://docs.github.com/en/billing/concepts/product-billing/github-actions)、[定时任务限制](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。免费额度可能变更，创建资源时仍需核对控制台所选计划。按免费计划配置，不主动升级付费；若注册要求银行卡，停在该步骤另找方案。

Render 的免费数据库 30 天到期，不能用于本方案。Render 后台 worker 和 cron 不免费，因此使用 Actions 做有限时长的真实采集处理。不开定时 HTTP 保活，不承诺全天在线或精确出刊时间。基础托管预计 0 元；模型 API 是单独的用量费用，应在模型供应商处设置充值和消费上限。

## 工作方式

```mermaid
flowchart LR
  Reader[浏览者] --> Render[Render 网页与 API]
  Render --> DB[Supabase PostgreSQL]
  Render --> Files[Supabase 私有文件存储]
  Actions[GitHub Actions 每小时] --> Sources[期刊 RSS / Europe PMC]
  Actions --> LLM[用户提供的模型 API]
  Actions --> DB
  Backup[每日加密备份任务] --> DB
  Backup --> Files
```

网页访问不会调用模型。定时任务每小时第 17 分钟触发，最多处理 20 分钟，任务队列和调用回执保存在数据库中，下次继续。初始信源每 3 小时检查一次；第一轮每个来源最多回补 3 篇，避免首次拉取历史资料产生大量模型调用。每日汇总仍使用原框架的北京时间逻辑，但依赖下一次 Actions 实际启动；有延迟时补齐。全文展示关闭，仅提供中文摘要和原文链接。

首轮抓取成功，所有 5 个来源健康；模型预算限制会使部分条目等待下一批，不代表抓取失败。精选页仅显示达到编辑门槛的内容，首批没有合格条目时可查看“全部动态”。公开网页、API、RSS、MCP、管理员登录和匿名后台拒绝已通过生产检查。

数据库通过 Supabase **session pooler 的 5432 端口**连接，适配 IPv4；不使用 6543 transaction pooler，因为项目用到了预处理语句等会话行为。见[官方连接说明](https://supabase.com/docs/guides/database/connecting-to-postgres)。专用项目位于新加坡，PostgreSQL 17.11；真实连接、迁移和 pg-boss 已验证。连接串使用 `sslmode=verify-full`；Render 与 Actions 用 `NODE_EXTRA_CA_CERTS=deploy/supabase-ca.crt` 信任官方 CA，备份客户端另外配置 `PGSSLROOTCERT`。本地运行也需在启动 Node 前设置该 CA 环境变量。[官方 SSL 说明](https://supabase.com/docs/guides/platform/ssl-enforcement)及[证书下载](https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt)。

## 内容与关键词

`industry/topics.json` 独立管理中药、天然产物、AI 制药、药物靶点、分子设计、蛋白结构、制剂递送、质量控制、临床、监管、论文和研究工具。修改主题关键词不会自动修改检索 API 的查询；采集查询在 `industry/sources.json` 单独维护，避免一个宽泛关键词让全部信源跑偏。

首批 5 个信源：Nature Reviews Drug Discovery、Acta Pharmacologica Sinica RSS，以及 Europe PMC 的中药/天然产物、AI 药物研发、Chinese Medicine 期刊三组检索。已检查 RSS 格式和 Europe PMC 返回字段。研究数据库索引不代表对研究结论背书；中文写作提示词区分计算、细胞、动物、临床和获批阶段，禁止把早期研究写成已证实疗效。初版偏研究内容，中文监管和企业官方源在验证抓取规则后再加入。

分类包括中药与天然产物、AI 制药、药理药效、临床、监管、产业、论文、研究工具和观点。保留框架的评分结构及原始 60/65/76 门槛；目前未用用户标注的药学样本校准，上线后应选一批真实入选和未入选样本再调。初版不接 X、微信公众号付费采集、Jina、向量 API、飞书推送和排名监控。

## 密钥和权限

所有实际密钥放 Render 环境变量、GitHub Actions Secrets 或本地忽略文件；不提交源码、数据库内容和截图。Supabase `service_role` 只用于后端私有存储，不进入浏览器。

| 位置 | 配置 |
| --- | --- |
| Render 秘密环境变量 | `DATABASE_URL`、`ADMIN_PASSWORD`、`SESSION_SECRET`、`IMG_PROXY_SIGN_SECRET`、`SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY` |
| Render 普通变量 | `SITE_URL`（实际 HTTPS 地址）、`SUPABASE_UPLOADS_BUCKET=pharma-uploads`；其余见 `render.yaml` |
| Actions Secrets | `DATABASE_URL`、`SESSION_SECRET`、`IMG_PROXY_SIGN_SECRET`、`LLM_API_KEY`；备份另外需 `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`BACKUP_ENCRYPTION_KEY` |
| Actions Variables | `SITE_URL`、`LLM_BASE_URL`、`LLM_MODEL`、可选 `LLM_EXTRA_JSON`、`COLLECT_ENABLED`、`MODEL_CALLS_ENABLED`、`BACKUP_ENABLED` |

`node deploy/init-secrets.mjs` 创建忽略的 `.env.cloud`，生成高强度随机管理密码和应用密钥。现有文件不覆盖。网站上的采集和模型阀门保持关闭；只在 Actions 中启用，并先完成单次手动试运行。必须先确认模型服务兼容 OpenAI chat completions，再打开定时采集。

Supabase 使用一个**新建的专用项目**，迁移启用 public 表的 RLS 并撤销 anon/authenticated 访问，防止匿名 REST 客户端读取反馈和设置。两个 Storage bucket 均为私有；截图由管理员鉴权接口读取，公开联系二维码通过网站对应接口提供。网站重启后从 Storage 恢复需要的原始文件，缓存文件可以重建。

## 配额和恢复

近 48 小时按来源发表的资料，可在现有总额度内使用每小时 40、每日 200 次请求预留；旧稿、人工重跑、事件摘要与回填共享其余背景额度。原分钟／小时／日总限额仍为 20／200／500。每次已发送请求记录不可修改的工作类别，已完成回执复用不增加次数，等待不会消耗未发送的次数。预留在 `processing.request-reserve` 设置管理，小额度服务的预留最多占其上限一半；旧记录按背景处理。

五个已验证来源通过 `config.preliminaryIndex=true` 开启文献索引先行。需有来源自身标识、期刊、可核对发表日期及明确药学关联，排除仅农用／食品／生态用途、未来日期、别名和被拒收条目；泛治疗、临床试验或中医字样本身不能证明药学关联，纯理疗等内容等待原处理流程。索引以原标题及“导读整理中”显示，只提供文献信息与原文入口，不显示推测结论、阶段或评分，也不自动精选。完成导读后保持同一个 ID 和收藏；从已公开索引晋升精选时，资料库持续可见，精选入口继续遵守发布门槛。

自动近 48 小时稿件在分析与材料提取队列中排在其他自动稿件前。周期扫描刷新尚未开始及等待重试的任务，使数日前及时收录的旧稿不会继续占据近期优先级；运行中、正在被领取及带人工重跑标记的任务不改。此优先级只决定排队顺序，每次付费调用仍经过总额度与背景额度检查。

后台“收录时效”展示尚待检查或整理的资料、未完成导读的索引，以及近七天新增可追踪记录从收录到首次公开的中位数和第 95 百分位数。旧公开记录没有可靠首次公开时间时保留未知，不使用收录时间或最近更新时间伪造延迟；已明确拒收的条目不计入等待。此指标不用于改变按原始发表日期的排序，也不代表信源尚未被本站发现的等待时间。

初始模型调用限额为每分钟 20、每小时 200、每天 500 次，向量/Jina/X/微信等额外付费渠道为 0。这是请求次数熔断，不能换算成固定金额，也不能保证不超过供应商余额；按实际 token 定价设置供应商限额。pg-boss 任务记录保留约一天，任务运行记录定期清理；新闻正文和模型回执不会自动按容量删除。数据库超过 400 MB 时 Actions 日志报警，后续需减少来源或归档。

这些限额按滚动 1 分钟、1 小时和 24 小时计算，午夜不会重置。实际发出的请求计数，已有回执复用不占新额度。有限批次先处理新资料，再恢复事件归组与摘要，之后补简报和整理旧稿；新稿仍未完成或本轮时间用完时，后续任务保留到下一轮。短暂等待的新稿会在本轮重新扫描，远期重试不会让批次无限等待。

自迁移 `0044` 起，事件预算等待与回执占用保存为持久待恢复记录，后台“运行”页显示数量、原因及下次检查时间。入队和消费等待记录在同一事务完成；更正标志合并保留。可识别的历史预算失败只导入一次并记审计，原任务仍留作历史记录。未知结果、来源失败或无效模型输出不作为正常预算等待恢复。

简报等待额度不会中断免费维护，缺失简报由以后批次补齐。旧稿仅因预算或回执占用而等待时，不计失败，不占滚动 24 小时的 20 篇名额。定时任务延迟会推迟实际恢复；后台的时间是下一次可检查时刻，不是完成承诺。采集任务启动前先运行增量迁移，预算和精选门槛保持现有配置。

数据库每日做一次 PostgreSQL 17 自定义格式 dump，只包含应用的 `public` 和 `pgboss` schema，不导出 Supabase 托管的内部系统。校验 archive 目录后 AES-256-GCM 加密，按 40 MB 分片写到私有 `pharma-backups/daily/<备份编号>/`，最后更新 `daily/latest.json`。这适配[免费单文件 50 MB 限制](https://supabase.com/docs/guides/storage/uploads/file-limits)。压缩 dump 上限 250 MB；超过时保留旧备份并报错。

轮换时先以禁止覆盖的方式写入 `daily/pending.json`，保存新旧两份清单，确认记录和当前指针后才上传新分片。并发申请失败的一方不上传。分片写入失败时保留轮换记录与已上传的分片，避免写入迟到后无法追踪。不得在写入状态尚未确定时继续轮换。遇到遗留记录时停止新轮换并告警。切换 `daily/latest.json` 后逐字核对清单，重新下载每个新分片并核对字节数与整包 SHA-256。再次确认清单及轮换记录未变后才清理旧分片。每个旧分片都须明确返回 404，最后清除并核实轮换记录已消失。正常仅保留最新一代。定时检查只证明下载内容与本次加密结果一致，未对每次备份做数据库恢复演练。

如发生轮换中断，暂停后续写入，先在受信任环境检查两份清单和分片。默认下载只读当前索引，若索引异常且轮换记录仍有前代清单，可用 `node deploy/download-backup.ts --previous` 单独取回旧代。首份备份没有前代，清理已经开始时旧代也可能不完整。先验证可用副本可解密并能在隔离空库恢复，再经授权核对与修复指针、清理残留对象，最后处理轮换记录。不要按上传时间或单次报错推定可删。不要与其他写入端并发操作。上传中断或外部并发写入可能留下未被清单引用的分片，也需核查。

上线前须复核存储和出站余量。正常定时轮换增加一次完整加密包下载，手动恢复验证共下载两次，失败、重试和应急核验另计。按每包 250 MiB 估算，30 次下载约 7.32 GiB。先核对实际加密包大小、下载次数、所属流量池和其他用量，不能用单包上限推定月度余量。密钥须单独保存。私有备份和数据库位于同一个 Supabase 项目，无法抵抗整个账号或项目被删除。备份不上传到公开 Actions artifacts。截图和二维码不在数据库 dump 中，恢复时还需要原来的文件 bucket。

手动运行备份 workflow 时，第一个任务只暂存备份。验证任务检查同一次运行和尝试编号，下载并解密暂存包，在临时运行器的本机空库 `pharma_restore` 恢复，检查应用表、来源和 RLS。通过后验证任务需先独占新归档目录中的 `publishing.json`，再核对轮换记录、切换当前清单并执行分片复核和清理。清理时须核查是否残留这份标记。验证失败时保留轮换记录并调查，不要单独重跑第二个任务，也不要直接删除旧备份。

隔离恢复还会检查真实调用的当前尝试记录、状态、服务、预算计时字段和任务分类保护。早期迁移只保留当时最后一次尝试，收到响应后校验失败也属于有效记录。校验不会重发请求或解除未知状态。恢复库自身无法证明回执与尝试没有一并丢失，也无法证明所有历史尝试都已保留。导入或回放记录如果丢失了唯一一次真实重试，可能与从未重试的记录无法区分。恢复生产处理前，须按同一备份时点的独立记录复核未知请求、滚动用量及预算配置。缺少依据时保持阻断，不得通过删除记录或重试来补证。

独立核验已有副本时，在获授权的受信任本机准备 PostgreSQL 17 和全新临时库 `pharma_restore`，仅用 `localhost` 或 `127.0.0.1` 和路径 `/pharma_restore` 设置 `VERIFY_DATABASE_URL`。通过私密配置提供存储地址、访问凭据、桶名和备份解密密钥。仅在本机运行 `node deploy/verify-cloud-backup.ts`。该模式只下载已发布的清单和分片，检查前后发现轮换未完或清单变化时不出具通过结果。前后比对不锁定远端。它不能代替同一手动运行及尝试编号的暂存包验证。核验会写入本机临时数据库，成功或失败后都需按内部数据保留要求销毁该库。机密数据不得带出批准的环境。

若要复核指定的已发布副本，先确认写入端已停止轮换，上一轮备份已结束。两步均在同一个获准环境、同一存储桶内完成，不在 CI 或 GitHub Actions 运行。

1. 用 `node deploy/verify-cloud-backup.ts --describe-current` 查看清单。只需要私密的存储配置，无需解密密钥或数据库地址。核对生成时间、密文字节数和分片数，在受信任终端内保留这次的完整 `fingerprint`。这一步没有下载分片，也没有验证可还原性。
2. 准备上文的隔离空库和解密密钥，运行 `node deploy/verify-cloud-backup.ts --verify-current <fingerprint>`。把占位符替换为原来的 64 位小写十六进制指纹。核对输出中的 `selection` 与第一步完全一致、`result.cloudBackupRestored` 为真，并按备份时点的独立记录核对关键数量和未知回执。不要在失败后自动重新选择最新清单。

指纹为清单原始字节的 SHA-256，不能证明备份来源、任务编号或数据绝对完整。若轮换未结束、清单变化或无法确定读取状态，停止本次核验。下载后会在还原前再次检查，还原后也会复查。发现变化时隔离库可能已有数据，不得复用或报告通过。遵循同一临时库保密与处置要求。此流程不发布或删除存储对象，也不为手动工作流确认待发布副本。

若手动备份上传后中断，先停写并确认原作业及迟到上传都已结束。取原手动运行编号与当次尝试号，在上述获准的隔离环境及全新空库中执行 `node deploy/verify-cloud-backup.ts --inspect-pending <运行编号> <尝试号>`。此命令只从远端读取 `pending.after` 对应的新代，核对编号、分片及摘要，解密并还原到本机空库。下载后和还原后都会复查轮换记录与指针。不得在 CI 或 GitHub Actions 中运行，不适用于定时备份。沿用前述临时库保密与处置要求。

- 仅当输出 `interruptedBackupInspected: true` 时，查看 `latestAtInspection`。`absent` 表示首代尚无指针，`before` 表示仍指向旧代。两种情况都应保持停写，另行审批后再决定如何恢复，不能认定新代已发布。
- `after` 表示指针已切换，仍需核对旧分片和发布标记。不要再次发布或自行删除对象。核验不获取发布权、不清理轮换记录，也不代替同次手动验证。
- 若编号不符、分片缺失、指针异常或核验时发生变化，保留现场并停止。前代仍可用时可按上文独立取回。不能用新的尝试号重放。

两种恢复入口都要求写明数据库用户名、单个主机名或 IPv4 地址及库名，使用简单的库名。省略端口时固定使用 5432。连接参数只接受单个 `sslmode`，默认 `require`，本机临时库关闭 TLS 需显式指定 `sslmode=disable`。还原工具在一个事务内导入归档。若导入失败，归档内的改动会回滚。导入前单独安装的 `pg_trgm` 扩展可能保留。导入后的校验失败也可能留下完整的临时数据库。命令只报告失败阶段，临时清单随任务清理。旧版本留下的 `restore-error.log` 可能含原始数据，须按敏感文件处理，不得上传到工单或 CI。

在受信任本机设置私有存储环境变量，运行 `node deploy/download-backup.ts` 获取和校验分片；设置 `BACKUP_ENCRYPTION_KEY`，执行 `node deploy/decrypt-backup.mjs <加密文件> <输出.dump>`。将 `DATABASE_URL` 改为新的空库，再用 PostgreSQL 17 客户端执行 `node deploy/restore-backup.ts <输出.dump>`；它会拒绝含有应用表的目标，安装必要扩展并跳过已存在的 schema 创建语句。核对文件 bucket 并再次运行迁移。不要把真实备份恢复进公共测试库。暂停项目需从 Supabase 控制台恢复；Actions 自动停用需从 GitHub 重新启用，平时定期维护仓库。

## 上线步骤和用户需要提供的内容

1. 授权 GitHub；创建公开 `pharma-radar` 仓库。授权 Render 和 Supabase，选免费计划。账号注册、验证码和服务条款由账号持有人完成。
2. 创建专用 Supabase 项目和私有两个 bucket，配置 pooler 数据库连接；运行迁移和 seed。
3. 推送定制代码，先运行完整 Linux CI；创建 Render Free Web Service，配置密钥和实际域名；检查网页、管理登录、匿名访问、API/RSS/MCP 和持久化上传。
4. 提供模型供应商、兼容 API 基础 URL、模型名、API key，可选模型参数；配置 Secrets，手动运行一次小批量采集；核对摘要、用量和错误后启用小时任务。
5. 核对实际公开条款和隐私内容，填写运营者显示称呼与联系邮箱；保留源码许可证和上游归属；确认后开放最终站点。
6. 首次备份和解密恢复验证；交付站点地址、后台入口、仓库和修改关键词的位置。

不必提供域名或额外服务器，先使用 `*.onrender.com`。不要在聊天里粘贴 GitHub/Render/Supabase 密码；优先官方授权。运营者已确认为 Lemon，公开联系邮箱 Lemon7500@163.com；公开条款与隐私内容已获运营者确认。模型使用 DeepSeek 的 `deepseek-flash`，关闭 thinking；实际密钥保存在忽略的私密配置和云端 Secrets 中。
