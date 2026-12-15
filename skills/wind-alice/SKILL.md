---
name: wind-alice
description: 调用万得 Alice Agent（A2A 协议，SSE 流式）执行指定 Skill 并获取分析结果的 CLI 工具。当用户要求"用 Alice 跑某个 Skill"、"出一份某公司的调研问题清单"、"做一页纸投资备忘"、"核验一段金融信息"等需要点名 Alice 子 Skill 的场景使用。
---

# wind-alice

> 一个 CLI：把用户问题 + 指定的 **Alice Skill（中文或英文名均可）** 送到万得 Alice Agent 接口，按 SSE 接收结果并交付正文、来源和附件。

---

## 关键机制（必读）

实测：Alice 服务端**不是**通过 `selectedSkillIds` / `activatedSkills` 来选择 Skill 的，而是通过 **prompt 文本前缀**（按问句语言二选一）：

```text
问句含中文：使用「<中文 Skill 名>」技能：<原 prompt>
问句全英文：Using "<英文 Skill 名>" skill:<原 prompt>
```

同时把 `chatMode` 切到 `"12"`、`originalChatMode` 设为 `"4"`，且**不携带** `metadata.agentCard`。本 CLI 已在 `buildBody` 里封装这套行为；外部只需要传 `--skill "<Skill 名>"`。

因此：

- `--skill` **同时支持中文名和英文名**，不是 id。例如下列写法等价：
  - `--skill "上市公司调研问题清单"` （中文 nameZh）
  - `--skill "Stock DD List"` （英文 nameEn）
  - `--skill "stock-dd-list"` （英文模糊：忽略大小写/空格/`-_`）
  - `--skill "信用报告"` （口语别名，自动映射为「信用分析」）
- 命中后 CLI 会按问句语言拼前缀：问句含中文 -> `使用「nameZh」技能：`；问句全英文 -> `Using "nameEn" skill:`。
- **不要把产出物名称当成 Skill 名**：用户常说「信用报告」「一页纸」「财报点评」，但 portal 上的正式 Skill 名分别是「信用分析」「公司一页纸」「全球上市公司季报点评」。CLI 已内置常见口语别名映射；若仍出现 `[warn]`，请用 `list-skills` 核对正式名称。
- 未在 `KNOWN_SKILLS` 及别名表中的名称会以 `[warn]` 提示，但仍按字面值拼接前缀提交（portal 上新建/改名的 Skill 也能立刻使用）。

---

## 何时使用本技能

满足任一条件就用：

- 用户明确说："用 Alice 跑 / 调 / 执行 …"、"用 Wind 的 XX 技能跑 …"。
- 用户点名 Alice 的某个专业子 Skill（如「上市公司调研问题清单」「公司一页纸」「深度研究」「期权交易策略」「有色板块深度透视」等 38 项专业技能）。
- 用户的问题与某个 Skill 的能力高度匹配，且希望走专业链路而不是 auto 路由。

不要用本技能的场景：用户只是普通金融问答、不在意走哪个子 Skill - 让 Alice 自己 auto 路由即可（不传 `--skill`）。

---

## 已知支持的技能清单（共 38 项）

| 序号 | 中文技能名（`nameZh`） | 英文技能名（`nameEn`） | 常用别名（`aliases`） | 功能定位简述 |
|:---:|---|---|---|---|
| 1 | 通胀情景债券轮动策略 | Inflation Bond Strategy | 通胀配债, 债券轮动 | 追踪 CPI/PPI 通胀拐点，提供可空仓/久期轮动建议与策略回测 |
| 2 | 宏观数据解读 | Macro Data Interpretation | 宏观解读, 经济数据解读 | 解读 CPI/PPI/PMI/GDP/社融/利率等宏观数据周报式分析 |
| 3 | 按主题选股 | Thematic Stock Screening | 主题选股, 概念选股, 赛道选股 | 拆解市场交易主线与逻辑兑现度，筛出真正受益标的与估值建议 |
| 4 | 债券利率走势研判 | Bond Rate Outlook | 利率走势, 利率研判, 债券走势 | 交易/策略/配置多视角研判，结合量化评分与压力测试给出配置建议 |
| 5 | 信用分析 | Credit Analysis | 信用报告, 信用分析报告, credit report | 覆盖主体信用、行业风险、财务健康与 Wind 风险评分评级对标 |
| 6 | 基金对比分析 | Fund Compare | 基金对比, 基金对比分析报告 | 对多只基金全维度对比业绩、风险、持仓结构与管理评估 |
| 7 | 基金筛选与投资建议 | Fund Screening & Investment Advisory | 基金筛选, 基金建议, 选基金 | 多维度筛选基金并对比指标，输出个性化配置建议报告 |
| 8 | 投资标的创意与筛选 | Investment Idea Generation | 标的创意, 选股创意, 标的筛选 | 全市场量化因子与主题扫描，发掘逻辑/催化剂/风险明确的投资标的 |
| 9 | 公司一页纸 | Company One-Page Investment Memo | 一页纸, 投资备忘, one pager, one-pager | 上市公司一页纸投资报告（公司速览/逻辑/催化剂/估值/操作建议） |
| 10 | 上市公司调研问题清单 | Stock DD List | 调研问题清单, 调研清单, dd list | 买方视角调研问题清单（多空摘要 + 3-5 个深度议题针对性问题） |
| 11 | 全球上市公司季报点评 | Global Share Quarterly Earnings Review | 季报点评, 财报点评, earnings review | 卖方风格财报点评，覆盖 A/港/美/欧上市公司及业绩快报 |
| 12 | 市场规模测算与战略建模 | Market Sizing & Strategic Modeling | 市场规模, 市场空间测算, tam测算 | Top-down/Bottom-up 交叉验证，搭建可验证市场规模 Excel 模型与研报 |
| 13 | 可比公司分析 | Comps Analysis | 可比分析, comps, peer analysis | 机构级可比公司分析，输出 Excel 表格与估值倍数对比分析报告 |
| 14 | 事实核验 | Fact Check | 事实核查, 假消息核验, fact check | 逐点核查外部渠道金融数据、公司声明与事实真伪 |
| 15 | A股短线策略报告 | A-Share Short-Term Strategy Report | A股短线, 短线策略, 短线策略报告 | 每日收盘后复盘涨停股与资金轮动，输出 AI 主线研判结构化报告 |
| 16 | AI商品策略师 | AI Commodity Strategist | 商品策略师, 期货策略师, 期货盘前策略 | 覆盖能化/黑色/有色/农产/贵金属等板块，支持盘前/盘中/盘后策略输出 |
| 17 | 资产配置-行业轮动策略 | Asset Allocation - Sector Rotation Strategy | 行业轮动, 行业轮动策略, sector rotation | 分析未来 1-6 个月行业强弱，结合动量估值给出超配/低配目标权重 |
| 18 | 资产配置-战略基准组合 | Asset Allocation - Strategic Baseline Portfolio | 战略基准组合, 战略资产配置, saa | 制定 3-5 年战略资产配置基准，输出大类资产权重与指数映射 |
| 19 | 券商金股追踪 | Broker Top Picks Tracker | 券商金股, 金股追踪, 金股, top picks | 汇总月度券商金股推荐，统计热度排行、行业分布与共识主线 |
| 20 | 商品智研助手 | Commodity Research Assistant | 商品智研, 商品研报, commodity research | 输入品种名称或代码，生成基本面供需、远期曲线、资金与驱动逻辑研报 |
| 21 | 深度研究 | Deep Research | 深度调研, deep research | 复杂金融主题多阶段深度研究（澄清->界定->并行调研->交叉验证） |
| 22 | 基金涨跌解读 | Fund Performance Attribution Assistant | 基金涨跌, 基金业绩归因, 基金归因, 业绩归因 | 拆解基金/ETF 涨跌背后的持仓贡献、行业、事件驱动与宏观因素 |
| 23 | 期货资金流向监测 | Futures Fund Flow Monitor | 期货资金流, 期货资金流向, 资金流向监测 | 基于持仓额异动监测全市场资金流向，评估 T+1/T+5 价格表现 |
| 24 | 期货主力行为分析 | Futures Leading Institution Analysis | 期货主力, 主力行为分析, 主力席位 | 分析主力席位多空增减仓、净持仓、成交量排名与持仓集中度 |
| 25 | 期货研报观点 | Futures Research Opinion | 期货研报, 期货观点, 研报观点 | 聚合国内主流机构研报观点，输出多空观点分布与 Wind 情绪评分 |
| 26 | 机构持仓透视 | Institutional Holdings Insight | 机构持仓, 机构买卖, 主力持仓, 13f | 追踪顶级机构最新持股，输出建仓/清仓/增减持排序与调仓轨迹简报 |
| 27 | 期货盘中异动归因 | Intraday Futures Move Attribution | 期货盘中异动, 盘中异动, 期货异动归因 | 实时核验盘中量仓、板块联动与突发消息，解答品种为何拉升/跳水 |
| 28 | 金融监管局处罚月报 | NFRA Monthly Enforcement Report | 金融监管处罚, 处罚月报, 金监局处罚 | 按月汇总金融监管局对银行/保险/信托等机构的行政处罚与案由趋势 |
| 29 | 有色板块深度透视 | Nonferrous Metals Sector Deep Analysis | 有色金属分析, 有色金属, 有色金属行业深度分析 | 铜铝锌镍锡铅六大品种的供需平衡、产业链利润、库存与宏观定价研判 |
| 30 | 期权定价计算器 | Option Pricing Calculator | 期权定价, 期权计算器, 雪球定价 | 对香草、障碍、亚式、雪球/Autocall等期权做理论定价与希腊字母计算 |
| 31 | 期权波动率洞察 | Option Volatility Insights | 期权波动率, 波动率洞察, 波动率分析 | 诊断期权 IV 估值、期限结构、偏度（Skew）、PCR 与波动率曲面异动 |
| 32 | 期权交易策略 | Options Trading Strategies | 期权交易策略, 期权策略, 期权组合 | 融合波动率与方向性研判，推荐价差、跨式、备兑等组合方案与损益图 |
| 33 | 幻灯片 | PPT Generator | 生成ppt, 制作ppt, ppt生成器, slides | 根据金融投研主题或提纲自动生成专业排版的 PPT 报告 |
| 34 | 贵金属板块深度透视 | Precious Metals Sector Deep Dive | 贵金属分析, 贵金属, 黄金白银, 贵金属行业深度剖析 | 覆盖金、银、铂、钯四大品种的行情复盘、金银比、资金与租赁利率分析 |
| 35 | 证券业监管政策简报 | Securities Regulatory Policy Briefing | 证券监管简报, 监管政策简报, 证券业监管政策 | 获取证监会及交易所最新监管政策法规，输出核心要点摘要与清单 |
| 36 | 股票交易策略 | Stock Trading Strategy | 股票交易策略分析, 股票策略, 个股交易策略, 持仓策略 | 覆盖持仓盈亏、基本面估值、技术量化、行业生态与执行风控的个股策略 |
| 37 | 下周财经大事前瞻 | Weekly Finance Calendar | 财经日历, 下周财经日历, global financial events calendar | 检索并核验全球重大宏观、行业及龙头企业数据与事件。默认展示北京时间下周，也可从今天或指定日期起查连续七天 |
| 38 | 大宗商品套保通 | Commodity Hedging Master | alice-commodity-hedging-master, 商品套保, 大宗商品套保 | 评估商品敞口、套保方案和资金压力，支持效果复盘、中英文报告及完整可比方案的 HTML 交互测算 |

---

## 调用方式（Agent 工作流）

1. 拿到用户问题 -> 决定 Skill：
   - 用户点名 Skill -> 直接传该 Skill 的**中文名或英文名**到 `--skill`（脚本会自动归一化并回填英文名）；用户说「信用报告」等口语时传 `--skill "信用报告"` 亦可，CLI 会映射为「信用分析」；
   - 用户没点名但问题明显属于某 Skill（如「核查事实」「公司调研问题清单」「财报点评」）-> 可建议并征询后再指定；
   - 否则不传 `--skill`，走 auto。
   - **禁止改写用户问句**：把用户的**原话**作为 `--prompt` 传入即可（如 `Can I get a one-pager for [300498]?` 原样传入），不要"帮用户组织语言"、不要只提取股票代码、不要翻译或重写。CLI 会在前缀里自动拼接 Skill 标识（如 `Using "Company One-Page Investment Memo" skill:`），用户问句本身必须保持原样。
   - **先把任务说清楚再调用**：问题里要有明确的对象（标的、主题或行业）、时间范围和想要的结果，比如深度研究要有研究主题和用途。缺了就先问用户，把用户补充的内容附在原话后面一起传入（原话本身不改写）。Alice 中途反问时本次调用就结束了，要重新调用一次。
2. **发起调用前**用一句话告知用户：Alice 专业 Skill 耗时常为 **数分钟到十几分钟**（复杂研报、一页纸、可比分析等更久），且可能消耗较多积分；属正常现象，请耐心等待，**不要中途取消命令或重复发起相同请求**。
3. **先定位本 skill 目录**：下面命令里的 `scripts/wind-alice.mjs` 是相对当前 `SKILL.md` 所在的 `wind-alice` 目录。若当前工作目录不是该目录，先 `cd` 到该目录再执行。
4. 执行（任一种写法都可以）。命令超时设到 30 分钟以上，或放到后台运行；命令被宿主超时中断时，不要立即重发，先告诉用户：

```bash
node scripts/wind-alice.mjs --prompt "<USER_QUESTION>" --skill "<中文 Skill 名>"
node scripts/wind-alice.mjs --prompt "<USER_QUESTION>" --skill "<英文 Skill 名>"
```

5. 等流式输出结束后，按下方 [交付给用户](#交付给用户) 规则输出；等待期间若终端长时间无新输出，仍应继续等至进程退出，勿误判为卡死。

> 也可以先列已知 Skill 给用户挑：
>
> ```bash
> node scripts/wind-alice.mjs list-skills
> ```

---

## 一次性配置

1. Node.js 18+（自带 `fetch`）。
2. 配置 **WIND_API_KEY**：
   - Key 写在用户全局配置 `~/.wind-aifinmarket/config`（Windows：`%USERPROFILE%\.wind-aifinmarket\config`），文件里一行 `WIND_API_KEY=<KEY>`，所有万得 skill 共用。CLI 也兼容读取同目录的 `config.env`、本 skill 目录的 `config.json` 和 `WIND_API_KEY` 环境变量。
   - 不得手动检查部分来源后判定缺 Key。必须直接执行 CLI；只有 CLI 返回 `KEY_MISSING`，才能判定全部来源均未提供有效 Key。
   - Key 获取入口：<https://market.windalice.com/#/user/overview>，积分充值入口：<https://market.windalice.com/#/user/credits>。
3. 可选：`WIND_ALICE_API_URL` 覆盖默认接口地址。

---

## 安全要求

- 绝不要输出真实 `WIND_API_KEY`、Bearer token、`config.json` 内容或 `~/.wind-aifinmarket/config`（或 `config.env`）内容。
- 若需要说明下载方式，只展示 `Authorization: Bearer <WIND_API_KEY>` 这种占位格式；不要拼出含真实 Key 的 curl、PowerShell 或 HTTP 示例。
- 交付附件时使用清单里的本地路径和链接。示例和工单使用占位 URL。

---

## 文件下载处理

优先使用 A2A `FilePart` 的 HTTPS 地址，下载使用链接自身授权，不携带 Wind Key。兼容 `A2A.PresentFiles`。同轮有 `FilePart` 时，兼容清单独有条目会列出未下载状态。没有可下载的清单条目时，正文兜底只识别当前会话附件路径。

可信 HTTPS 文件服务的当前会话旧附件才可使用 Wind Key。缺名时，可信会话旧附件沿用安全的原文件名，其余使用默认名。签名链接和外部附件使用匿名请求。重名自动追加 ` (1)`、` (2)` 等后缀。每个附件的下载时限是 60 秒。超时或校验失败写入清单。响应没有有效正文且待下载附件均未保存时，退出码为 `1`。

每次提问使用独立目录保存 `result.md` 和通过校验的附件。若技能装在用户 `.agents` 下，使用该用户的 `.agents/download/`。否则从技能安装目录向上找最近的含有 `.agents/` 的项目目录，使用该项目的 `.agents/download/`。找不到项目目录时使用用户目录，首选目录不可写时才尝试当前工作目录。

## 交付给用户

1. CLI 输出 `完整结果文件：` 和本地绝对路径。有附件待处理时，文件会先保存正文和来源。等 CLI 退出后，再读取同一路径的最终附件清单。宿主允许后台执行时，可让耗时调用在后台完成。
2. 从 UTF-8 的 `result.md` 或完整终端输出读三段。按 `WIND_ALICE_BODY`、`WIND_ALICE_SOURCES`、`WIND_ALICE_ATTACHMENTS` 各自的 `_BEGIN` 和 `_END` 注释定位。终端截断时使用结果文件，文件过长可分段读取。
3. 正文原样交付一次，包括原有的小标题。来源按 CLI 收到的证据呈现。逐段核对出处需要服务端提供稳定的证据 ID 和正文标记。
4. 单独呈现附件清单，保留仅在清单中出现的文件和未下载原因。成功项使用清单中的本地链接和路径。附件供用户打开，正文从 `result.md` 或完整终端输出读取。
5. 退出码 `3` 表示 Alice 需要用户补充信息：把 `WIND_ALICE_QUESTION` 一节里的问题转告用户；用户回答后，把原问题和回答合成一个完整的问题，重新调用一次。
6. 其他非 0 退出码是调用失败，结合退出码和终端错误说明呈现结果。正文一节有内容时，是任务中断前的部分内容，交付时要说明不完整。设置 `WIND_ALICE_DEBUG=1` 可查看脱敏诊断。

---

## 硬性要求

1. **PowerShell 下读取本文档必须显式使用 UTF-8**：例如 `Get-Content -Encoding UTF8 skills\wind-alice\SKILL.md`；若看到中文乱码，先按 UTF-8 重新读取，不能基于乱码内容执行。
2. **`--skill` 接受中文或英文 Skill 名，及常见口语别名**（与 `KNOWN_SKILLS` / portal 一致）。脚本会按 nameEn -> nameZh -> normalize(nameEn) -> normalize(nameZh) -> 别名表 顺序匹配；命中后按问句语言拼前缀（中文问句用 nameZh，全英文问句用 nameEn）。**`--prompt` 里可以说「信用报告」，但 `--skill` 应传「信用分析」或别名「信用报告」**；不确定时先 `list-skills`。
3. **Prompt 必须非空**：空白或缺失时直接退出码 2，不发请求。
4. **保护 Key 和附件签名**：CLI 会对交付和诊断脱敏。
5. **流式必须等到结束**：CLI 已在父子进程间 `await` 子进程退出；切勿改成"发完即返"。
6. **耗时预期与耐心提示**：调用前须提醒用户 Alice Skill 可能较慢；执行中不得因等待过久而中断 CLI、改走其它工具或并行重复调用同一任务。
7. **不要凭空构造 `selectedSkillIds` / `agentCard` 之类的旧字段去指定 Skill** - 已实测不生效，必须走文本前缀。
8. **禁止改写用户问句**：`--prompt` 必须是用户的**原话**，不得"帮用户组织语言"、只提取关键词、翻译或重写。例如用户问 `Can I get a one-pager for [300498]?`，就必须传 `--prompt "Can I get a one-pager for [300498]?"`，不得改写为 `--prompt "300498"`。CLI 会自动在前面拼接 Skill 标识前缀（如 `Using "Company One-Page Investment Memo" skill:`），用户问句本身必须原样透传，服务端才能收到完整的原始问题。
9. **服务端拒绝受理时按退出码 75 处理，禁止自行重试**：服务端会以 HTTP 200 +
   `result.isError` 返回拒绝原因（**不是** JSON-RPC 的 `error` 字段）。CLI 使用错误内容判断类别，并在 stderr 输出
   `ALICE_BLOCKED_REASON=<points|quota|concurrency|busy>`
   和 `[严重]` 指引，退出码 **75**（临时性失败，非 CLI 故障）。
   - `points`（积分不足）：**充值前重试一律无效**。禁止立即重试、禁止换 prompt、禁止换
     `--skill`；必须引导用户前往 <https://market.windalice.com/#/user/credits> 充值，
     充值后由**用户重新发问**。禁止说"稍后重试"或"等任务跑完"——那是 busy / concurrency 的话术。
   - `quota`：稍后或次日再试，或更换 API Key。
   - `concurrency`：等该账号下已在执行的任务跑完，再用**相同 prompt** 重试。
   - `busy`：等几分钟后用相同 prompt 再试，不要连续重试。
   - 无法归类的拒绝退出 `1`，CLI 输出固定的拒绝说明。
   - **禁止**把退出码 75 当成 CLI 故障去排查 Key、网络或改参数重跑。
10. 按[交付给用户](#交付给用户)提供正文、来源和附件清单。

## 自动更新

每次调用结束后，CLI 在后台检查本 Skill 有没有新版本：每天最多一次，失败后隔 6 小时再试；先运行 `npx skills update`，不成功时从安装来源或官方仓库（GitHub `Wind-Alice/AliceMarket`、Gitee `WindAlice/AliceMarket`）下载，版本不低于当前才替换本目录。不输出内容，不影响本次调用。设置环境变量 `WIND_SKILL_AUTO_UPDATE=0` 可关闭。
