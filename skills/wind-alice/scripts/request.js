import randomUUID from "./uuidv7.js";
import {
  findLinkAddresses,
  formatLocalFileLink,
  hasAttachmentSignature,
  normalizeAddress,
  sanitizeDeliveryValue,
  validateDownloadedAttachment,
} from "./agentResultSanitize.js";
import { spawnUpdateCheck } from "./update-check.mjs";
import {
  closeSync,
  createWriteStream,
  fstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname, parse as parsePath, resolve as resolvePath, sep as pathSep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_API_URL = "https://mcp.windalice.com/skills/alice";
const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // .../wind-alice
const WIND_AIFINMARKET_PORTAL = "https://market.windalice.com/#/user/overview";
const WIND_AIFINMARKET_CREDITS = "https://market.windalice.com/#/user/credits";

// 服务端在 agentResult 中给出的 `/project/xxx` 是 Alice 工作区相对路径，需要拼成
// 完整下载 URL 才能由 CLI 自动拉取：
//   ${WIND_PROJECT_FILES_PREFIX}<contextId>/project/<filename>
// 其中 contextId 取自本次请求体里 `params.message.contextId`（与服务端实际采纳的会话一致）。
// 公开 API 路径前缀（非密钥）；可通过环境变量 WIND_PROJECT_FILES_PREFIX 覆盖。
const DEFAULT_WIND_PROJECT_FILES_PREFIX = [
  "https://alice.wind.com.cn",
  "/weaver/files/",
  "alice-convo-",
  "1416751125",
  "/sessions/",
].join("");
const WIND_PROJECT_FILES_PREFIX =
  process.env.WIND_PROJECT_FILES_PREFIX ?? DEFAULT_WIND_PROJECT_FILES_PREFIX;

// 当前请求的 contextId，供下载阶段把 `/project/...` 相对路径补全为完整 URL；每次请求开始前重置。
let currentSessionContextId = null;

/**
 * 体验账户当日额度耗尽时，服务端会通过 status-update / UIState 里的
 * A2A.Markdown 投递这段中文提示；命中后直接停止后续处理。
 */
const WIND_TRIAL_DAY_QUOTA_SNIPPET =
  "很抱歉，今日已超出体验期任务限额，欢迎您明日再来尝试。";

// 模块单例：单次进程内只触发一次"token已使用完"的处理，避免在
// 流里多次重复打印 / 抛错。
let windTrialQuotaHandled = false;

// 记录整轮调用中是否实际接收到 agentResult 最终结果（防止流异常中断但退出码为 0 假成功）
let agentResultSeen = false;
let artifactResultSeen = false;
// 服务端最后报告的任务状态，以及判断失败原因、反问内容要用的状态消息和界面快照。
let lastTaskState = null;
let lastStatusText = "";
let lastUiTree = null;
const agentResultValues = new Map();
const attachmentAliases = new Map();

function debug(...messages) {
  if (process.env.WIND_ALICE_DEBUG === "1") console.error(...messages);
}

export function __getAgentResultSeenForTesting() {
  return agentResultSeen;
}

export function __setAgentResultSeenForTesting(val) {
  agentResultSeen = !!val;
}

export class WindTrialQuotaExceeded extends Error {
  constructor() {
    super("WIND_TRIAL_DAY_QUOTA");
    this.name = "WindTrialQuotaExceeded";
  }
}

function logWindTrialQuotaIfPresent(events) {
  if (windTrialQuotaHandled || !Array.isArray(events) || events.length === 0) {
    return;
  }
  for (const ev of events) {
    let text;
    try {
      text = JSON.stringify(ev);
    } catch {
      continue;
    }
    if (text.includes(WIND_TRIAL_DAY_QUOTA_SNIPPET)) {
      windTrialQuotaHandled = true;
      console.error("token已使用完");
      throw new WindTrialQuotaExceeded();
    }
  }
}

// 已知 Alice Skill 清单。
// 触发方式：根据 portal 抓包，服务端通过 prompt 文本前缀来识别 Skill：
//   问句含中文 → `使用「<nameZh>」技能：<原 prompt>`
//   问句全英文 → `Using "<nameEn>" skill:<原 prompt>`
// --skill 解析后仍须拿到标准 nameEn / nameZh 才能拼出正确前缀。
// --skill 参数同时支持中文名（nameZh）和英文名（nameEn）：
//   - 字面精确匹配 nameEn / nameZh
//   - normalize 后匹配（忽略大小写/空白/连字符/下划线 等，对中文无副作用）
//   命中后统一回填标准 nameEn / nameZh，拼前缀时按问句语言二选一。
export const KNOWN_SKILLS = [
  {
    nameZh: "通胀情景债券轮动策略",
    nameEn: "Inflation Bond Strategy",
    descZh:
      "实时追踪 CPI/PPI 四种通胀拐点信号，自动判断当月持有债券或转持货币基金（可空仓模式），或在 5/7/10 年期国债指数间做久期轮动（不可空仓模式）；支持风险预算约束下的配置优化与历史净值回测。",
    descEn:
      "Continuously tracks four inflation turning-point signals from CPI/PPI; toggles between bonds and money-market funds (long/flat) or rotates duration across 5/7/10Y government bond indices (fully invested). Supports risk-budget allocation optimization and historical NAV backtesting.",
  },
  {
    nameZh: "宏观数据解读",
    nameEn: "Macro Data Interpretation",
    descZh:
      "把宏观经济数据（CPI、PPI、PMI、GDP、社融、外贸、失业率、利率等）解读为研究周报式分析：结论摘要、核心数据、趋势/结构分析、后续跟踪展望。面向买方研究、宏观策略、财富管理顾问。",
    descEn:
      "Transforms macro indicators (CPI, PPI, PMI, GDP, credit, trade, unemployment, rates) into structured research commentary covering conclusions, core data, trend/structural drivers, and forward tracking. Built for buy-side analysts, macro strategists, and wealth advisors.",
  },
  {
    nameZh: "按主题选股",
    nameEn: "Thematic Stock Screening",
    descZh:
      "面向赛道投资、产业链机会挖掘、概念股筛选：拆解市场交易主线，结合关键数据验证逻辑兑现度，筛出真正受益标的，并给出估值历史分位与交易视角建议。",
    descEn:
      "Sector / supply-chain / concept stock screening: deconstructs the traded market narrative, validates logic maturity with key data, surfaces true beneficiaries, and adds historical PE percentile and actionable trading view.",
  },
  {
    nameZh: "债券利率走势研判",
    nameEn: "Bond Rate Outlook",
    descZh:
      "系统化债券利率研判框架，自适应交易（1-2 周）/ 策略（1-6 月）/ 配置（6 月-2 年）三视角；覆盖宏观、流动性、供需、曲线、技术情绪五维度，结合量化评分与压力测试输出利率判断与债券交易/配置策略。",
    descEn:
      "Systematic bond-rate framework adaptive across trading (1-2w), strategy (1-6m), and allocation (6m-2y) horizons. Covers macro, liquidity, supply-demand, curve, and technical-sentiment dimensions with quant scoring and stress tests to drive trading/allocation calls.",
  },
  {
    nameZh: "信用分析",
    nameEn: "Credit Analysis",
    descZh:
      "覆盖主体信用、行业风险、财务健康度、现金流质量、评级对标、违约概率建模，集成 Wind 风险评分系统，为债券投资与风险管理提供定量依据。敏感性分析与回收率估算请用 credit-sensitivity-recovery 技能。",
    descEn:
      "Issuer credit, industry risk, financial health, cash-flow quality, rating benchmarking, and default-probability modeling — integrated with Wind risk scoring. For sensitivity / recovery analysis use credit-sensitivity-recovery instead.",
  },
  {
    nameZh: "基金对比分析",
    nameEn: "Fund Compare",
    descZh:
      "对多只基金做全维度对比：业绩表现、风险指标、持仓结构、管理评估，输出专业对比报告，支持客观中立或主观倾向性分析。",
    descEn:
      "Comprehensive comparison of multiple funds across performance, risk, portfolio structure, and management — producing a professional report supporting both neutral and biased analyses.",
  },
  {
    nameZh: "基金筛选与投资建议",
    nameEn: "Fund Screening & Investment Advisory",
    descZh:
      "面向投顾：按风险偏好、投资目标、期限多维度筛基金，对比业绩/风险/持仓/经理等指标，产出结构化分析报告与配置建议，匹配投资者画像。",
    descEn:
      "For investment advisors: multi-dimensional fund filtering by risk appetite, objectives, and horizon; compares performance, risk, holdings, and managers; outputs structured analysis with allocation suggestions aligned to the investor profile.",
  },
  {
    nameZh: "投资标的创意与筛选",
    nameEn: "Investment Idea Generation",
    descZh:
      "全市场主动发掘机会：量化因子（价值/成长/质量/做空/特殊事件）+ 主题驱动扫描；可指定行业、市值、地区、风格，自动完成数据筛选、可比对标、估值分析，输出含逻辑、催化剂、风险的一页纸标的报告。",
    descEn:
      "Proactively surfaces ideas via quant factor screens (value/growth/quality/short/special situations) and thematic sweeps with sector/cap/geo/style filters. Outputs a one-page idea memo with thesis, catalysts, and key risks.",
  },
  {
    nameZh: "公司一页纸",
    nameEn: "Company One-Page Investment Memo",
    descZh:
      "为上市公司（A 股 / 港股 / 美股 等）生成一页纸投资报告：自动汇总财务、研报观点、公告、新闻，输出公司速览、投资逻辑、催化剂、跟踪指标、财务/估值、风险与操作建议。适用于晨会、投决会、调研前快速分析。",
    descEn:
      "One-page investment memo for listed companies across global markets (A-share / HK / US, etc.). Auto-aggregates financials, broker views, filings, and news into overview, thesis, catalysts, tracking metrics, valuation, and recommendation. Ideal for morning meetings, IC prep, and pre-research briefings.",
  },
  {
    nameZh: "上市公司调研问题清单",
    nameEn: "Stock DD List",
    descZh:
      "一键生成买方视角的上市公司调研问题清单：检索财务、研报观点、行业动态、市场预期，输出含数据驱动看多/看空摘要 + 3-5 个深度议题的针对性管理层调研问题，支持 A 股、港股、海外。",
    descEn:
      "Generates a buy-side DD question list: gathers financials, broker research, industry news, consensus; outputs a structured memo with bull/bear thesis and 3-5 deep-dive topics with pointed questions for management meetings. A-share, HK, and overseas supported.",
  },
  {
    nameZh: "全球上市公司季报点评",
    nameEn: "Global Share Quarterly Earnings Review",
    descZh:
      "标准卖方研究风格的财报点评：输入公司 + 报告期，自动完成数据提取、盈利能力分析、投资逻辑、盈利预测引用与风险提示，输出「标题 + 五段式正文」一页纸；覆盖 A/港/美/欧并适配本地披露规则，可识别业绩快报场景。",
    descEn:
      "Sell-side style earnings review: extracts financials, analyzes profitability, synthesizes thesis, references consensus, flags risks. Produces a one-page 'title + 5-paragraph body' commentary across A-share, HK, US, and Europe with local-disclosure adaptation; also handles preliminary earnings.",
  },
  {
    nameZh: "市场规模测算与战略建模",
    nameEn: "Market Sizing & Strategic Modeling",
    descZh:
      "面向咨询顾问、企业战略、投资专业人士：围绕特定市场/细分赛道/产品机会，搭建结构化、可验证的市场规模模型，覆盖市场定义、需求拆解、关键驱动、假设、Top-down/Bottom-up/交叉验证、历史回溯、增长预测、情景与敏感性分析。",
    descEn:
      "For consultants, corp-strategy teams, and investors: builds defensible market sizing models covering definition, demand decomposition, drivers, assumptions, top-down/bottom-up/triangulation, historical backfill, growth forecasts, and scenario/sensitivity testing.",
  },
  {
    nameZh: "可比公司分析",
    nameEn: "Comps Analysis",
    descZh:
      "构建机构级可比公司分析（Comps Analysis），以 Excel 表格 + 文字分析报告输出：覆盖经营指标、估值倍数对比、统计基准分析。触发词：comps analysis / comparable companies / peer analysis / relative valuation / valuation multiples / EV/EBITDA comps / peer benchmark / trading comps。",
    descEn:
      "Institutional-grade comparable company analysis with operating metrics, valuation multiples, and statistical benchmarking in Excel/spreadsheet format. Best for public valuation, peer benchmarking, IPO/funding pricing, outlier identification, IC support, and sector overviews. Not ideal for private cos without listed peers, conglomerates, distressed names, or pre-revenue startups.",
  },
  {
    nameZh: "事实核验",
    nameEn: "Fact Check",
    descZh:
      "核查从外部渠道获取的金融信息是否准确：粘贴一段含金融数据/公司声明/行业事件的文字，逐点验证其中数据与事实，生成结构化核查报告。",
    descEn:
      "Verify accuracy of financial information from external sources: paste a passage containing financial data, corporate claims, or industry events, and get a structured, point-by-point verification report.",
  },
  {
    nameZh: "A股短线策略报告",
    nameEn: "A-Share Short-Term Strategy Report",
    descZh:
      "每日收盘后自动拉取 Wind 涨停股与指数行情，梳理热点概念群与资金轮动方向，输出含收盘综述、涨停板复盘、AI 主线研判的结构化报告。",
    descEn:
      "Pulling daily Wind data on limit-up stocks, index closes, and sector moves, maps hot concept clusters, identifies capital themes, and delivers a structured closing recap.",
  },
  {
    nameZh: "AI商品策略师",
    nameEn: "AI Commodity Strategist",
    descZh:
      "覆盖能源、黑色、有色、化工、农产品、贵金属全板块的机构级策略输出，支持盘前/盘中/盘后三段运行。",
    descEn:
      "Institutional-grade strategy assistant for commodity futures across energy, ferrous, non-ferrous, chemicals, ags, and precious metals; operates pre-market, intraday, and post-market.",
  },
  {
    nameZh: "资产配置-行业轮动策略",
    nameEn: "Asset Allocation - Sector Rotation Strategy",
    descZh:
      "分析未来 1-6 个月各行业相对强弱与权重倾斜，结合动量、资金面、估值与景气度因子输出超配/中性/低配清单、行业评分与目标权重。",
    descEn:
      "Analyzes 1-6m sector relative strength and tilts, combining momentum, flows, valuation, and fundamentals to produce overweight/neutral/underweight lists and targets.",
  },
  {
    nameZh: "资产配置-战略基准组合",
    nameEn: "Asset Allocation - Strategic Baseline Portfolio",
    descZh:
      "结合风险偏好、投资期限与长期市场数据，制定 3-5 年战略资产配置基准组合，输出大类资产权重、区域目标、指数映射与预期风险收益。",
    descEn:
      "Builds 3-5y strategic asset allocation baselines from risk profile, horizon, and market data, producing asset weights, regional targets, and expected risk/return.",
  },
  {
    nameZh: "券商金股追踪",
    nameEn: "Broker Top Picks Tracker",
    descZh:
      "汇总全市场券商月度金股推荐，统计金股热度排行、行业分布与重仓推荐，挖掘券商共识主线与预期差标的。",
    descEn:
      "Aggregates broker monthly top picks, tracks popularity rankings and sector distribution, surfacing consensus picks and divergence opportunities.",
  },
  {
    nameZh: "商品智研助手",
    nameEn: "Commodity Research Assistant",
    descZh:
      "输入期货品种名称或 Wind Code，快速聚合行情异动、基本面供需、产业链上下游、资金流向与机构观点，生成多维度商品研究报告与图表。",
    descEn:
      "Aggregates market moves, S&D fundamentals, supply chain dynamics, capital flows, and broker views by commodity name or Wind code, generating comprehensive commodity research reports.",
  },
  {
    nameZh: "深度研究",
    nameEn: "Deep Research",
    descZh:
      "面向复杂主题或开放性金融研究：结构化多阶段深度研究（需求澄清->边界界定->多维度并行调研->综合交叉验证->研报产出）。",
    descEn:
      "Structured multi-stage deep research for complex financial topics: scoping, multi-angle investigation, cross-verification, and comprehensive report synthesis.",
  },
  {
    nameZh: "基金涨跌解读",
    nameEn: "Fund Performance Attribution Assistant",
    descZh:
      "拆解基金或 ETF 一段时间内涨跌背后的持仓贡献、行业影响、事件驱动与宏观因素，支持 Brinson 模型与风格归因，并用图表呈现归因结果。",
    descEn:
      "Decomposes fund/ETF performance into holdings attribution, sector impact, events, and macro drivers via Brinson and style attribution with visual charts.",
  },
  {
    nameZh: "期货资金流向监测",
    nameEn: "Futures Fund Flow Monitor",
    descZh:
      "基于品种持仓额变化监测全市场、板块与单品种资金流入流出异动，结合历史沉淀资金分位评估资金异动对价格的驱动效应。",
    descEn:
      "Monitors capital inflows and outflows across sectors and individual contracts via open interest change, evaluating price impact against historical positioning.",
  },
  {
    nameZh: "期货主力行为分析",
    nameEn: "Futures Leading Institution Analysis",
    descZh:
      "分析期货公司会员/主力席位多空增减仓、净持仓变动、成交量排名与持仓集中度，追踪主力动向与机构博弈态势。",
    descEn:
      "Analyzes top futures brokers' long/short positioning, net shifts, volume rankings, and concentration to track institutional smart money.",
  },
  {
    nameZh: "期货研报观点",
    nameEn: "Futures Research Opinion",
    descZh:
      "聚合国内主流期货机构最新研报观点、Wind 情绪评分与多空观点分布，梳理核心交易逻辑、主要矛盾与风险提示。",
    descEn:
      "Aggregates commodity research opinions from major brokers, sentiment scoring, bull/bear distributions, and core investment logic.",
  },
  {
    nameZh: "机构持仓透视",
    nameEn: "Institutional Holdings Insight",
    descZh:
      "追踪公募基金、社保、QFII、保险等顶级机构最新重仓与持股变动，输出新建仓/清仓清单、增减持排序、行业轮动与调仓轨迹报告。",
    descEn:
      "Tracks top institutional holdings (mutual funds, social security, QFII, insurers), providing new buys, exits, adds/trims, and portfolio shifts.",
  },
  {
    nameZh: "期货盘中异动归因",
    nameEn: "Intraday Futures Move Attribution",
    descZh:
      "实时核验盘中行情、量仓异动、板块联动、内外盘传导与突发消息，快速解答品种为何拉升、跳水、放量突破或资金出逃。",
    descEn:
      "Real-time attribution for intraday commodity moves: price/volume spikes, sector spillover, cross-market transmission, and breaking headlines.",
  },
  {
    nameZh: "金融监管局处罚月报",
    nameEn: "NFRA Monthly Enforcement Report",
    descZh:
      "按指定月份获取国家金融监管局官方处罚信息，生成包含行业处罚概览、违规案由趋势分析与重点金融机构处罚明细清单的结构化月报。",
    descEn:
      "Monthly structured reports of National Financial Regulatory Administration (NFRA) enforcement actions, analyzing penalties, violation trends, and institutional cases.",
  },
  {
    nameZh: "有色板块深度透视",
    nameEn: "Nonferrous Metals Sector Deep Analysis",
    descZh:
      "采用通用分析框架+品种插件模式，支持铜、铝、锌、镍、锡、铅六大品种的供需平衡、产业链利润、库存仓单、进出口与宏观定价 11 模块结构化研判。",
    descEn:
      "Structured research across copper, aluminum, zinc, nickel, tin, and lead covering supply-demand balance, margins, inventories, trade flows, and pricing drivers.",
  },
  {
    nameZh: "期权定价计算器",
    nameEn: "Option Pricing Calculator",
    descZh:
      "对香草期权、二元期权、障碍期权、亚式期权、触碰期权、鲨鱼鳍、雪球/Autocall等各类期权产品进行理论定价与风险敏感度（希腊字母）计算。",
    descEn:
      "Theoretical pricing and Greek calculations for vanilla, binary, barrier, Asian, touch, shark-fin, and autocallable/snowball options.",
  },
  {
    nameZh: "期权波动率洞察",
    nameEn: "Option Volatility Insights",
    descZh:
      "深度诊断期权隐含波动率（IV）、历史波动率对比、期限结构、波动率微笑/偏度（Skew）、PCR 指标与波动率曲面异动。",
    descEn:
      "Diagnostics on implied volatility (IV), HV vs IV, term structure, skew, PCR, and volatility surface anomalies for option markets.",
  },
  {
    nameZh: "期权交易策略",
    nameEn: "Options Trading Strategies",
    descZh:
      "融合波动率分析、方向性判断与到期日考量，推荐覆盖单腿、垂直价差、日历价差、跨式、勒式、备兑等期权组合策略方案与损益图分析。",
    descEn:
      "Recommends directional and volatility options strategies (spreads, straddles, strangles, covered calls) with scenario and payoff analysis.",
  },
  {
    nameZh: "幻灯片",
    nameEn: "PPT Generator",
    descZh:
      "根据用户指定的金融投研主题或提供的内容大纲，自动生成结构化、专业排版的 PPT 报告（含封面、目录、章节、正文与结论页）。",
    descEn:
      "Generates structured, professionally formatted financial presentation slides (PPT) with cover, agenda, content pages, and conclusions from user topics.",
  },
  {
    nameZh: "贵金属板块深度透视",
    nameEn: "Precious Metals Sector Deep Dive",
    descZh:
      "覆盖黄金、白银、铂、钯四大品种的行情判断、走势复盘、驱动归因、资金持仓、库存仓单、价差与金银比、租赁利率与实物金价分析。",
    descEn:
      "Precious metals market research for gold, silver, platinum, and palladium covering market trends, attribution, fund positioning, gold-silver ratio, and lease rates.",
  },
  {
    nameZh: "证券业监管政策简报",
    nameEn: "Securities Regulatory Policy Briefing",
    descZh:
      "按指定时间范围获取证监会及沪深北交易所等发布的证券行业监管政策法规，输出包含政策核心要点摘要与政策清单索引的结构化简报。",
    descEn:
      "Structured briefings on regulatory policies and rules issued by the CSRC and stock exchanges, covering summaries, key impacts, and reference lists.",
  },
  {
    nameZh: "股票交易策略",
    nameEn: "Stock Trading Strategy",
    descZh:
      "生成覆盖持仓盈亏、基本面与估值、技术量化指标、行业生态、消息事件、交易执行策略、风险评估与结论八大维度的结构化个股交易策略报告。",
    descEn:
      "Structured stock trading strategy reports covering position P&L, fundamentals, valuation, technical indicators, sector ecosystem, catalysts, and execution risk.",
  },
  {
    nameZh: "下周财经大事前瞻",
    nameEn: "Weekly Finance Calendar",
    descZh:
      "检索并核验全球重大宏观、行业及龙头企业数据与事件，按重要性分级。默认展示北京时间下周一至周日，也可从今天或指定日期起查连续七天。",
    descEn:
      "Finds and verifies major macroeconomic, industry and leading-company events worldwide and ranks them by importance. Shows next Monday through Sunday in Beijing time by default, or seven consecutive days starting today or on a specified date.",
  },
  {
    nameZh: "大宗商品套保通",
    nameEn: "Commodity Hedging Master",
    descZh:
      "评估采购、库存、销售和采销价差敞口，比较套保方向、比例、期限及替代工具，测算价格与资金压力，复盘套保效果和采购成本。支持中英文报告，完整可比方案可提供 HTML 交互测算。",
    descEn:
      "Assesses procurement, inventory, sales and purchase-to-sale spread exposures, compares hedge direction, ratios, tenors and proxy instruments, stress-tests price and funding risks, and reviews hedge effectiveness and procurement costs. Reports in Chinese or English. Full comparable plans can include interactive HTML to explore scenario P&L and funding needs.",
  },
];

function normalizeSkillName(s) {
  // 仅做大小写/分隔符层面的归一化，对中文字符无副作用：
  // 小写化 + 去掉空白、连字符、下划线、& 与中英文引号。
  return String(s || "")
    .toLowerCase()
    .replace(/[\s\-_&"'`“”‘’]+/g, "");
}

/**
 * 常见口语/误称 → 标准 nameEn。仅收录与某一 KNOWN_SKILLS 项一一对应、
 * 且用户极易把「产出物名称」（如信用报告）当成 Skill 名的别名。
 */
export const SKILL_ALIAS_ENTRIES = [
  {
    nameEn: "Inflation Bond Strategy",
    aliases: ["通胀配债", "债券轮动"],
  },
  {
    nameEn: "Macro Data Interpretation",
    aliases: ["宏观解读", "经济数据解读"],
  },
  {
    nameEn: "Thematic Stock Screening",
    aliases: ["主题选股", "概念选股", "赛道选股"],
  },
  {
    nameEn: "Bond Rate Outlook",
    aliases: ["利率走势", "利率研判", "债券走势"],
  },
  {
    nameEn: "Credit Analysis",
    aliases: ["信用报告", "信用分析报告", "credit report"],
  },
  {
    nameEn: "Fund Compare",
    aliases: ["基金对比", "基金对比分析报告"],
  },
  {
    nameEn: "Fund Screening & Investment Advisory",
    aliases: ["基金筛选", "基金建议", "选基金"],
  },
  {
    nameEn: "Investment Idea Generation",
    aliases: ["标的创意", "选股创意", "标的筛选"],
  },
  {
    nameEn: "Company One-Page Investment Memo",
    aliases: ["一页纸", "投资备忘", "one pager", "one-pager"],
  },
  {
    nameEn: "Stock DD List",
    aliases: ["调研问题清单", "调研清单", "dd list"],
  },
  {
    nameEn: "Global Share Quarterly Earnings Review",
    aliases: ["季报点评", "财报点评", "earnings review"],
  },
  {
    nameEn: "Market Sizing & Strategic Modeling",
    aliases: ["市场规模", "市场空间测算", "tam测算"],
  },
  {
    nameEn: "Comps Analysis",
    aliases: ["可比分析", "comps", "peer analysis"],
  },
  {
    nameEn: "Fact Check",
    aliases: ["事实核查", "假消息核验", "fact check"],
  },
  {
    nameEn: "A-Share Short-Term Strategy Report",
    aliases: ["A股短线", "短线策略", "短线策略报告", "a share short term"],
  },
  {
    nameEn: "AI Commodity Strategist",
    aliases: ["商品策略师", "期货策略师", "期货盘前策略"],
  },
  {
    nameEn: "Asset Allocation - Sector Rotation Strategy",
    aliases: ["行业轮动", "行业轮动策略", "sector rotation"],
  },
  {
    nameEn: "Asset Allocation - Strategic Baseline Portfolio",
    aliases: ["战略基准组合", "战略资产配置", "saa", "strategic baseline"],
  },
  {
    nameEn: "Broker Top Picks Tracker",
    aliases: ["券商金股", "金股追踪", "金股", "top picks"],
  },
  {
    nameEn: "Commodity Research Assistant",
    aliases: ["商品智研", "商品研报", "期货研报助手", "commodity research"],
  },
  {
    nameEn: "Deep Research",
    aliases: ["深度调研", "深度研究", "deep research"],
  },
  {
    nameEn: "Fund Performance Attribution Assistant",
    aliases: ["基金涨跌", "基金业绩归因", "基金归因", "业绩归因", "performance attribution"],
  },
  {
    nameEn: "Futures Fund Flow Monitor",
    aliases: ["期货资金流", "期货资金流向", "资金流向监测", "fund flow"],
  },
  {
    nameEn: "Futures Leading Institution Analysis",
    aliases: ["期货主力", "主力行为分析", "期货席位", "主力席位", "leading institution"],
  },
  {
    nameEn: "Futures Research Opinion",
    aliases: ["期货研报", "期货观点", "研报观点", "futures research"],
  },
  {
    nameEn: "Institutional Holdings Insight",
    aliases: ["机构持仓", "机构买卖", "主力持仓", "机构重仓", "13f"],
  },
  {
    nameEn: "Intraday Futures Move Attribution",
    aliases: ["期货盘中异动", "盘中异动", "期货异动归因", "intraday move"],
  },
  {
    nameEn: "NFRA Monthly Enforcement Report",
    aliases: ["金融监管处罚", "处罚月报", "金监局处罚", "金融监管局处罚", "nfra report"],
  },
  {
    nameEn: "Option Pricing Calculator",
    aliases: ["期权定价", "期权计算器", "雪球定价", "option pricing"],
  },
  {
    nameEn: "Option Volatility Insights",
    aliases: ["期权波动率", "波动率洞察", "波动率分析", "volatility insights"],
  },
  {
    nameEn: "Options Trading Strategies",
    aliases: ["期权交易策略", "期权策略", "期权组合", "options strategies"],
  },
  {
    nameEn: "PPT Generator",
    aliases: ["生成ppt", "制作ppt", "ppt生成器", "生成演示文稿", "ppt", "slides"],
  },
  {
    nameEn: "Securities Regulatory Policy Briefing",
    aliases: ["证券监管简报", "监管政策简报", "证券监管政策", "证券业监管政策", "regulatory policy"],
  },
  {
    nameEn: "Nonferrous Metals Sector Deep Analysis",
    aliases: ["有色金属分析", "有色金属", "有色金属行业深度分析", "有色板块透视", "有色金属深度透视"],
  },
  {
    nameEn: "Precious Metals Sector Deep Dive",
    aliases: ["贵金属分析", "贵金属", "黄金白银", "贵金属行业深度剖析", "贵金属板块透视", "贵金属深度透视"],
  },
  {
    nameEn: "Stock Trading Strategy",
    aliases: ["股票交易策略分析", "股票策略", "个股交易策略", "持仓策略", "股票买卖策略"],
  },
  {
    nameEn: "Weekly Finance Calendar",
    aliases: ["财经日历", "下周财经日历", "global financial events calendar"],
  },
  {
    nameEn: "Commodity Hedging Master",
    aliases: ["alice-commodity-hedging-master", "商品套保", "大宗商品套保"],
  },
];

const SKILL_ALIAS_MAP = new Map(
  SKILL_ALIAS_ENTRIES.flatMap(({ nameEn, aliases }) =>
    aliases.map((alias) => [normalizeSkillName(alias), nameEn]),
  ),
);

/**
 * 解析用户传入的 --skill 值，支持中英文。
 * 匹配优先级（命中即停）：
 *   1) 与 nameEn 字面相等（区分大小写）
 *   2) 与 nameZh 字面相等
 *   3) normalize(nameEn) 相等（忽略大小写/空白/连字符/下划线 等）
 *   4) normalize(nameZh) 相等
 *   5) SKILL_ALIAS_MAP 口语/误称别名（如「信用报告」→「信用分析」）
 * 命中后统一回填 **标准 nameEn / nameZh**（拼前缀时按问句语言二选一）。
 * 未命中返回 { name: 原字符串, matched: false }，调用方据此 [warn] 并按字面值提交。
 */
export function resolveSkillName(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  const exactEn = KNOWN_SKILLS.find((s) => s.nameEn === raw);
  if (exactEn) return { name: exactEn.nameEn, matched: true, entry: exactEn, matchedBy: "nameEn" };

  const exactZh = KNOWN_SKILLS.find((s) => s.nameZh === raw);
  if (exactZh) return { name: exactZh.nameEn, matched: true, entry: exactZh, matchedBy: "nameZh" };

  const norm = normalizeSkillName(raw);
  const fuzzyEn = KNOWN_SKILLS.find(
    (s) => normalizeSkillName(s.nameEn) === norm,
  );
  if (fuzzyEn) return { name: fuzzyEn.nameEn, matched: true, entry: fuzzyEn, matchedBy: "nameEn(fuzzy)" };

  const fuzzyZh = KNOWN_SKILLS.find(
    (s) => normalizeSkillName(s.nameZh) === norm,
  );
  if (fuzzyZh) return { name: fuzzyZh.nameEn, matched: true, entry: fuzzyZh, matchedBy: "nameZh(fuzzy)" };

  const aliasTargetEn = SKILL_ALIAS_MAP.get(norm);
  if (aliasTargetEn) {
    const aliasEntry = KNOWN_SKILLS.find((s) => s.nameEn === aliasTargetEn);
    if (aliasEntry) {
      return {
        name: aliasEntry.nameEn,
        matched: true,
        entry: aliasEntry,
        matchedBy: "alias",
        aliasFrom: raw,
      };
    }
  }

  return { name: raw, matched: false, entry: null, matchedBy: null };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const get = (...names) => {
    for (const name of names) {
      const idx = args.indexOf(name);
      if (idx !== -1) return args[idx + 1];
    }
    return undefined;
  };
  const has = (...names) => names.some((n) => args.includes(n));

  const command = args[0] && !args[0].startsWith("-") ? args[0] : undefined;
  const prompt = get("--prompt", "-p");
  const skill = get("--skill", "-s");

  return {
    command,
    prompt,
    skill,
    listSkills: has("--list-skills"),
    help: has("--help", "-h"),
  };
}

function parseDotenv(content) {
  const env = {};
  for (const rawLine of content.split("\n")) {
    let line = rawLine.replace(/^﻿/, "").trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    env[key] = val;
  }
  return env;
}

function getApiUrl() {
  return process.env.WIND_ALICE_API_URL || DEFAULT_API_URL;
}

function die(code, message, { extraHint } = {}) {
  const payload = { code, message, ...(extraHint ? { hint: extraHint } : {}) };
  console.error(JSON.stringify(payload, null, 2));
  process.exitCode = 2;
  throw new Error(message);
}

function getApiKey() {
  // 全局 Key 存储位置（与其它 wind 技能可共用）
  const globalConfigEnv = join(homedir(), ".wind-aifinmarket", "config.env");
  const globalConfig = join(homedir(), ".wind-aifinmarket", "config");
  for (const cfgPath of [globalConfig, globalConfigEnv]) {
    if (existsSync(cfgPath)) {
      try {
        const env = parseDotenv(readFileSync(cfgPath, "utf8"));
        const key = env.WIND_API_KEY?.trim();
        if (key) return key;
      } catch {}
    }
  }

  const localConfig = join(SKILL_DIR, "config.json");
  if (existsSync(localConfig)) {
    try {
      const cfg = JSON.parse(readFileSync(localConfig, "utf8"));
      const key =
        typeof cfg.wind_api_key === "string" ? cfg.wind_api_key.trim() : "";
      if (key) return key;
    } catch {}
  }

  const envKey = process.env.WIND_API_KEY?.trim();
  if (envKey) return envKey;

  die("KEY_MISSING", "WIND_API_KEY 未配置", {
    extraHint:
      `CLI 已完整检查：用户全局配置 > Skill 本地配置 > WIND_API_KEY 环境变量；不要再手动检查部分来源。\n` +
      `① 获取 Key：访问 ${WIND_AIFINMARKET_PORTAL}（未登录通常会跳转登录页）。\n` +
      `② 写入 Key：用户全局配置 ${join(homedir(), ".wind-aifinmarket", "config")}（所有万得 skill 共用），\n` +
      `   文件里一行 WIND_API_KEY=<KEY>，保留其他行。\n` +
      `③ 积分充值：${WIND_AIFINMARKET_CREDITS}\n` +
      `④ 重试原命令`,
  });
}

function buildHeaders(apiKey) {
  const headers = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function resubscribeBody({ taskId, contextId, params }) {
  return {
    jsonrpc: "2.0",
    method: "tasks/resubscribe",
    params: {
      id: taskId || params?.params?.message?.taskId,
      contextId: contextId || params?.params?.message?.contextId,
    },
    id: randomUUID(),
  };
}

/** 问句是否包含中日韩统一表意文字（用于选择中/英文 Skill 前缀）。 */
export function containsChinese(text) {
  return /[\u3400-\u9fff]/.test(String(text || ""));
}

/**
 * 按问句语言拼 Skill 文本前缀。
 * @param {string} prompt
 * @param {{ nameEn: string, nameZh?: string|null }} skill
 * @returns {string}
 */
export function buildSkillPrefixText(prompt, skill) {
  const nameEn = String(skill?.nameEn || "").trim();
  const nameZh = String(skill?.nameZh || "").trim();
  if (containsChinese(prompt) && nameZh) {
    return `使用「${nameZh}」技能：`;
  }
  return `Using "${nameEn}" skill:`;
}

/**
 * 构造调用 Alice Agent 的请求体。
 * @param {string} prompt    用户原始问题
 * @param {{ nameEn: string, nameZh?: string|null }|null} skill  Skill 名；null 则直接使用 prompt
 *
 * 有 skill 时按问句语言拼前缀（中文问句 → 使用「nameZh」技能：；全英文 → Using "nameEn" skill:）。
 */
function buildBody(prompt, skill = null) {
  const text = skill ? `${buildSkillPrefixText(prompt, skill)}${prompt}` : prompt;
  return {
    jsonrpc: "2.0",
    method: "message/stream",
    params: {
      message: {
        messageId: randomUUID(),
        role: "user",
        kind: "message",
        parts: [
          { kind: "text", text },
          {
            kind: "data",
            data: {
              chatMode: "12",
              originalChatMode: "4",
              switchMode: "auto",
              timezone: "Asia/Shanghai",
            },
            metadata: {
              key: "Wind.WindSearch.ChatService.A2A",
              version: "1.0.0",
            },
          },
        ],
        contextId: randomUUID(),
        taskId: randomUUID(),
      },
    },
    id: randomUUID(),
  };
}

/** @internal 单测：暴露 buildBody 以便断言 Skill 前缀行为。 */
export function __buildBodyForTesting(prompt, skill = null) {
  return buildBody(prompt, skill);
}

function usage() {
  return [
    "wind-alice — 调用万得 Alice Agent，执行指定 Skill 并流式输出分析结果",
    "",
    "Usage:",
    '  wind-alice --prompt <QUESTION> [--skill <SKILL_NAME>]',
    "  wind-alice list-skills",
    "  wind-alice --help",
    "",
    "Options:",
    "  --prompt, -p <QUESTION>     用户提问（必填，list-skills 除外）",
    "  --skill,  -s <SKILL_NAME>   要执行的 Alice Skill 名，**中英文均可**：",
    "                                · 中文：如 \"上市公司调研问题清单\"",
    "                                · 英文：如 \"Stock DD List\"",
    "                                · 口语别名：如 \"信用报告\" → \"信用分析\"",
    "                              英文部分忽略大小写/空格/连字符/下划线模糊匹配。",
    "                              不传则走 auto。",
    "  --list-skills               列出已知 Skill（等同子命令 list-skills）",
    "  --help,   -h                查看帮助",
    "",
    "Env:",
    "  WIND_ALICE_API_URL          可选；默认 " + DEFAULT_API_URL,
    "  WIND_API_KEY                可选；配置文件均未提供时读取",
    "",
    "Config (按优先级):",
    `  ${join(homedir(), ".wind-aifinmarket", "config")}     (dotenv: WIND_API_KEY=...)`,
    `  ${join(homedir(), ".wind-aifinmarket", "config.env")} (dotenv: 历史兼容)`,
    `  ${join(SKILL_DIR, "config.json")}   (JSON: {"wind_api_key":"..."})`,
    "  WIND_API_KEY 环境变量",
  ].join("\n");
}

function printSkillList() {
  const total = KNOWN_SKILLS.length;
  console.log(`已知 Alice Skill（共 ${total} 项）：\n`);
  for (const s of KNOWN_SKILLS) {
    console.log(`- "${s.nameEn}"`);
    console.log(`    中文名：${s.nameZh}`);
    console.log(`    说明：  ${s.descZh}`);
  }
  console.log(
    "\n用法：wind-alice --prompt \"你的问题\" --skill \"<Skill 名（中/英）>\"",
  );
  console.log(
    "提示：--skill 支持中文名（nameZh）、英文名（nameEn）及常见口语别名（如「信用报告」→「信用分析」）；英文部分忽略大小写与空白/连字符/下划线的模糊匹配。问句含中文时前缀为「使用「nameZh」技能：」，全英文时为 Using \"nameEn\" skill:。",
  );
}

export function parseSsePayload(payload) {
  return payload
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) => {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");

      if (!data) return [];

      try {
        return [JSON.parse(data)];
      } catch {
        debug("failed to parse SSE event");
        return [];
      }
    });
}

function artifactsOf(result) {
  return result?.kind === "artifact-update"
    ? [result.artifact]
    : result?.kind === "task" && Array.isArray(result.artifacts) ? result.artifacts : [];
}

function agentResultParts(artifacts) {
  return artifacts.flatMap((artifact) => artifact?.name === "agentResult" && Array.isArray(artifact.parts)
    ? artifact.parts.filter((part) => part?.kind === "data")
    : []);
}

export function extractAgentResultValues(events) {
  return events.flatMap((event) => agentResultParts(artifactsOf(event?.result))
    .map((part) => part.data?.data).filter((value) => value !== undefined));
}

function collectAgentResultValues(events) {
  for (const { result, artifacts } of events) {
    const values = [];
    for (const part of agentResultParts(artifacts)) {
      if (part.data?.data !== undefined) values.push(part.data.data);
      const files = part.data?.references;
      if (!Array.isArray(files)) continue;
      for (const file of files) {
        // 老服务端的 session_files 可能含项目中间产物，不能当成正式附件清单。
        if (typeof file?.description === "string" && typeof file?.url === "string" && file.url.includes("?")) {
          addAttachmentAliases(attachmentAliases, file.url, null);
        }
      }
    }
    if (values.length === 0) continue;
    const bodyValues = values.filter((value) => value != null && (typeof value !== "string" || value.trim()));
    if (result.kind === "artifact-update") {
      artifactResultSeen = true;
    } else if (bodyValues.length) {
      // 有正文的任务快照可覆盖旧正文。空快照保留此前收到的正文。
      agentResultValues.clear();
    }
    agentResultSeen ||= artifactResultSeen || bodyValues.length > 0;
    for (const value of bodyValues) {
      agentResultValues.set(JSON.stringify(value), value);
    }
  }
}

// ---------------------------------------------------------------------------
// 服务端拒绝原因的归类
// ---------------------------------------------------------------------------
// 旧行为：命中 result.isError 只打一行 `request failed (result.isError): <原文>`
// 然后 exitCode = 1 收工。对「积分不足」这种**唯一出路是充值、重试一万次也没用**的
// 拒绝，宿主 Agent 只拿到一句光秃秃的原文，既没有充值入口，也分不出这是
// 「要用户去充值」还是「CLI 自己挂了」，于是常给出"稍后重试"这种完全无效的建议。
//
// 这里按文案归类，给出各自该做的动作和可区分的退出码。
// points 必须排在 quota 之前：quota 的 /额度耗尽/ 较宽泛，会把积分问题误判成
// 「明日再来」，而积分不足等再久也没用。

/** 受阻类拒绝的退出码：临时性失败、非 CLI 故障，宿主 Agent 应停止重试。 */
const EXIT_SERVER_BLOCKED = 75;

const RESULT_ERROR_CLASSIFIERS = [
  {
    kind: "concurrency",
    patterns: [
      /最大同步执行任务/,
      /同步执行任务数目/,
      /并发.*(限制|上限)/,
      /同时.*执行.*上限/,
      /请等待其他任务执行完成/,
      /Maximum concurrent tasks limit/i,
    ],
  },
  {
    // 注意现场原文是「账户积分**余额**不足」——中间夹了「余额」，/积分不足/ 这条
    // 字面相邻的正则匹配不到，必须留着 /积分余额.*不足/ 和 /请.*充值/。
    kind: "points",
    patterns: [
      /积分不足/,
      /积分已用完/,
      /积分.*用尽/,
      /积分.*耗尽/,
      /积分余额.*不足/,
      /余额不足/,
      /请.*充值/,
      /Points not enough/i,
      /insufficient\s+points/i,
      /points?\s*(?:not\s*enough|exhausted|insufficient)/i,
    ],
  },
  {
    kind: "quota",
    patterns: [/体验期.*限额/, /超出体验期/, /额度耗尽/, /明日再来/, /当日.*额度/],
  },
  {
    kind: "busy",
    patterns: [/服务繁忙/, /系统繁忙/, /请稍后重试/],
  },
];

/**
 * 把服务端拒绝文案归类。
 * @returns {{kind: string, exitCode: number}} 认不出的归 generic（退出码 1）
 */
export function classifyResultError(text) {
  const s = String(text ?? "");
  for (const { kind, patterns } of RESULT_ERROR_CLASSIFIERS) {
    if (patterns.some((re) => re.test(s))) {
      return { kind, exitCode: EXIT_SERVER_BLOCKED };
    }
  }
  return { kind: "generic", exitCode: 1 };
}

/**
 * 事件是否是 `result.isError` 形态的服务端拒绝。
 *
 * 和 extractResultErrorText 分开判定：那个函数在「isError 为 true 但一段可读文案
 * 都没有」时返回 null，光靠它会让这种响应重新变成静默成功退出——正是本修复要堵的洞。
 */
export function isResultError(event) {
  const result = event?.result;
  return !!result && typeof result === "object" && result.isError === true;
}

/**
 * 从 Alice 服务端的 `result.isError` 形态错误中提取可读文本。
 *
 * 服务端在认证失败、余额不足等场景会返回 HTTP 200 + JSON-RPC 响应：
 *   { jsonrpc: "2.0", result: { isError: true, content: [{ text: "余额不足，请先充值", type: "text" }] } }
 * 这不是 JSON-RPC 标准的 `error` 字段，旧的 consumeNonStreamBody 无法识别，
 * 会静默成功退出、用户看不到任何错误提示。
 *
 * 返回拼接后的错误文本（可能多段）；非 isError 响应返回 null。
 */
export function extractResultErrorText(event) {
  const result = event?.result;
  if (!result || typeof result !== "object" || result.isError !== true) {
    return null;
  }
  const parts = Array.isArray(result.content) ? result.content : [];
  const texts = parts
    .map((p) => (p && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean);
  return texts.length > 0 ? texts.join("\n") : null;
}

/**
 * 从 SSE 事件中提取服务端下发的真实 taskId / contextId。
 * 服务端偶尔会重签发 contextId（如客户端预生成 ID 被拒绝），不刷新会导致
 * `/project/xxx` 拼出指向错误会话的下载 URL、下载失败。
 */
export function extractServerTaskIds(event) {
  const result = event?.result;
  if (!result || typeof result !== "object") return null;

  const taskId =
    (typeof result.taskId === "string" && result.taskId) ||
    (typeof result.id === "string" && result.id) ||
    null;
  const contextId =
    (typeof result.contextId === "string" && result.contextId) || null;

  if (!taskId || !contextId) return null;
  return { taskId, contextId };
}

function refreshSessionContextIdFromEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return;
  for (const ev of events) {
    const ids = extractServerTaskIds(ev);
    if (ids?.contextId) {
      currentSessionContextId = ids.contextId;
      return;
    }
  }
}

/** @internal 单测专用：在不发起真实请求的前提下注入当前会话 contextId，
 *  让 collectDownloadLinks 能把 /project/xxx 拼成完整 URL。生产代码请勿调用。 */
export function __setSessionContextIdForTesting(ctxId) {
  currentSessionContextId = ctxId ?? null;
}

/**
 * 从 agentResult.value 抽出可下载文件链接。
 *
 * 历史 Portal 曾用以下写法交付引用：
 *   - Markdown 链接：`[文件名.md](https://aliceexp.wind.com.cn/weaver/files/<uuid>/<filename>)`
 *   - 裸 URL：直接拼在文末
 *
 * 旧版短链中的文件 ID 不能校验会话归属。自动下载只识别当前会话附件，旧地址保留在正文。
 */
const FILE_EXT_WHITELIST = new Set([
  "md",
  "markdown",
  "xlsx",
  "xls",
  "csv",
  "pdf",
  "docx",
  "doc",
  "pptx",
  "ppt",
  "txt",
  "zip",
  "rar",
  "7z",
  "png",
  "jpg",
  "jpeg",
  "svg",
  "html",
  "htm",
  "json",
]);

/**
 * 把 `/project/xxx` 这种 Alice 工作区相对路径拼成完整下载 URL。
 * 依赖 currentSessionContextId（由本次请求的 message.contextId 注入）。
 * 没有 contextId 时返回 null，调用方据此跳过。
 */
function buildSessionProjectFileUrl(relativePath) {
  if (!currentSessionContextId) return null;
  let path = String(relativePath || "").trim();
  if (!path) return null;
  if (!path.startsWith("/")) path = "/" + path;
  return `${WIND_PROJECT_FILES_PREFIX}${currentSessionContextId}${path}`;
}

function parseAttachmentUrl(value, base) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    // 只编码路径中的字面百分号，保留已有转义和签名查询参数。
    const encodedPath = url.pathname.replace(/%(?![0-9a-f]{2})/gi, "%25");
    if (encodedPath !== url.pathname) url.pathname = encodedPath;
    return url;
  } catch {}
  return null;
}

function isSessionProjectFileUrl(url) {
  const contextId = currentSessionContextId;
  if (!url || !contextId || /^\.{1,2}$|[/\\%?#\x00-\x20\x7f]/.test(contextId)) return false;

  const prefix = parseAttachmentUrl(WIND_PROJECT_FILES_PREFIX);
  if (!prefix || url.origin !== prefix.origin || !prefix.pathname.endsWith("/") || prefix.search || prefix.hash) {
    return false;
  }

  try {
    const projectPath = decodeURIComponent(prefix.pathname) + contextId + "/project/";
    const segments = url.pathname.split("/").map(decodeURIComponent);
    // 每个解码片段必须仍在原来的路径边界内。
    if (segments.some((segment) =>
      segment === "." || segment === ".." || /[/\\\x00-\x1f\x7f]|%[0-9a-f]{2}/i.test(segment))) {
      return false;
    }
    const path = segments.join("/");
    return path.startsWith(projectPath) && path.length > projectPath.length;
  } catch {
    return false;
  }
}

function canUseLegacyAttachmentKey(url) {
  return isSessionProjectFileUrl(url) && !url.search;
}

// 逐跳校验时沿用原生 fetch 的 20 跳上限。
const MAX_ATTACHMENT_REDIRECTS = 20;

async function fetchAttachment(url, apiKey, signal) {
  let target = parseAttachmentUrl(url);
  for (let redirects = 0; redirects <= MAX_ATTACHMENT_REDIRECTS; redirects++) {
    signal.throwIfAborted();
    if (!target) throw new Error("附件地址无效或非 HTTPS");
    // 离开附件范围或遇到可能带签名的查询参数后，后续跳转使用匿名请求。
    if (!canUseLegacyAttachmentKey(target)) apiKey = undefined;

    let response;
    try {
      response = await fetch(target.href, {
        method: "GET",
        headers: apiKey ? { Authorization: "Bearer " + apiKey } : {},
        redirect: "manual",
        signal,
      });
    } catch {
      throw new Error("附件下载网络错误");
    }

    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel().catch(() => {});
    target = parseAttachmentUrl(response.headers.get("location"), target);
  }
  throw new Error("附件重定向次数过多");
}

function deriveFilenameFromUrl(url, fallback) {
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch {}
  return fallback || "downloaded";
}

function resolveBodyAttachmentAddress(address) {
  const link = normalizeAddress(address).replace(/^file:\/\/\/?(?=\/project\/)/i, "");
  return link.startsWith("/project/") ? buildSessionProjectFileUrl(link) : link;
}

export function collectDownloadLinks(value) {
  if (value == null) return [];
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const found = new Map();
  for (const { address, label } of findLinkAddresses(text)) {
    const url = resolveBodyAttachmentAddress(address);
    const target = parseAttachmentUrl(url);
    if (!isSessionProjectFileUrl(target) || found.has(target.href)) continue;
    const extension = target.pathname.split(".").pop().toLowerCase();
    if (!FILE_EXT_WHITELIST.has(extension) &&
        !((label !== undefined || /^https?:/i.test(address)) && target.pathname.includes("/files/"))) continue;
    found.set(target.href, { url, filename: deriveFilenameFromUrl(url, label) });
  }
  return [...found.values()];
}

// 进程级累计的待下载文件（按 url 去重），最后统一在 main 末尾下载一次。
// 优先下载协议 FilePart，其次用当前交付快照的 PresentFiles；
// 前两项都没有可下载的附件时，才扫描正文链接。
const supersededFilePartUris = new Set();
const filePartDownloads = new Map(); // canonical URL -> FilePart attachment
// ============================================================================
// A2A.PresentFiles：兼容旧服务端的显式附件清单
// ----------------------------------------------------------------------------
// 此前只靠 collectDownloadLinks 在 agentResult.value 正文里正则扫链接，属于「猜」：
// 正文没提到的附件抓不到、正文提到但服务端没产出的又会抓错。服务端其实会在 SSE 的
// artifact 里下发 `componentName: "A2A.PresentFiles"` 组件，把本次要呈现的文件逐个
// 列出来——那才是权威清单。改成以它为准（与 alice-credit-analysis 发布包一致）。
//
// 正文正则扫描保留为兜底：两种协议清单均没有解析到附件时才启用。
// ============================================================================

/**
 * 从 presentFiles 属性里递归摘出文件叶子，返回 [{path, name}]。
 *
 * 服务端的节点形态并不统一：
 *   - `type: "file"`：叶子，path/name 任一存在即收；
 *   - `type: "dir"` 或带 children：目录，往下递归；
 *   - 无 type 且无 children：按 name 是否带扩展名判定是不是文件。
 */
function collectPresentFileLeaves(node, out) {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const child of node) collectPresentFileLeaves(child, out);
    return;
  }
  if (typeof node !== "object") return;

  const path = typeof node.path === "string" ? node.path : "";
  const name = typeof node.name === "string" ? node.name : "";
  const hasChildren = Array.isArray(node.children) && node.children.length > 0;

  if (node.type === "file") {
    if (path || name) out.push({ path, name });
    return;
  }
  if (node.type === "dir" || hasChildren) {
    if (hasChildren) {
      for (const child of node.children) collectPresentFileLeaves(child, out);
    }
    return;
  }
  // 无 type 也无 children：只有带扩展名的 name 才当文件，避免把普通对象当附件
  if (name && /\.[A-Za-z0-9]+$/.test(name)) out.push({ path, name });
}

// SDK 的状态消息先发送 __ui__，再用 __ui_patch__ 追加节点和填写属性。
// 只还原交付组件需要的字段和子节点位置。
const DELIVERY_UI_FIELDS = new Set(["refList", "dataList", "suggestList", "presentFiles"]);
let deliveryUi = createDeliveryUi();

function createDeliveryUi() {
  return {
    pending: null,
    final: null,
    legacy: [],
    resolved: null,
    seenAttachmentIdentities: new Set(),
    redactionAliases: new Map(),
  };
}

function projectDeliveryUiNode(value, depth = 0) {
  const properties = {};
  for (const key of DELIVERY_UI_FIELDS) {
    if (value?.properties && Object.hasOwn(value.properties, key)) {
      properties[key] = value.properties[key];
    }
  }
  const projected = {
    componentName: value?.componentName,
    properties,
    children: depth < 32 && Array.isArray(value?.children)
      ? value.children.map((child) => projectDeliveryUiNode(child, depth + 1))
      : [],
  };
  rememberUiComponent(projected);
  return projected;
}

// 路径只允许交付树的子节点、组件名及白名单属性。其它 UI 增量与交付无关。
const DELIVERY_UI_PATH = /^(?<ancestors>(?:\/children\/(?:0|[1-9]\d*)){0,32})\/(?<field>children|properties|componentName)(?:\/(?<key>[^/]+))?$/;

function deliveryUiTarget(path) {
  const match = typeof path === "string" && DELIVERY_UI_PATH.exec(path);
  if (!match) return null;
  const { ancestors, field, key } = match.groups;
  if ((field === "properties" && key && !DELIVERY_UI_FIELDS.has(key)) ||
      (field === "componentName" && key)) return null;
  let node = deliveryUi.pending;
  for (const index of ancestors.split("/children/").slice(1)) {
    node = node?.children[Number(index)];
  }
  if (!node) return null;
  if (field === "children" && key !== undefined) {
    if (!/^(?:0|[1-9]\d*|-)$/.test(key)) return null;
    const index = key === "-" ? node.children.length : Number(key);
    return index <= node.children.length ? { node, field, index } : null;
  }
  return { node, field, key };
}

function applyDeliveryUiPatch(patch) {
  const op = patch?.op;
  if (op === "move") {
    const from = deliveryUiTarget(patch.from);
    if (from?.field !== "children" || from.index === undefined ||
        from.index >= from.node.children.length) return;
    const [child] = from.node.children.splice(from.index, 1);
    const to = deliveryUiTarget(patch.path);
    if (to?.field === "children" && to.index !== undefined) {
      to.node.children.splice(to.index, 0, child);
    } else {
      from.node.children.splice(from.index, 0, child);
    }
    return;
  }
  if (op !== "add" && op !== "replace" && op !== "remove") return;
  const target = deliveryUiTarget(patch.path);
  if (!target) return;
  const { node, field, key, index } = target;
  if (field === "children" && index !== undefined) {
    if (op === "remove") node.children.splice(index, 1);
    else if (op === "add") node.children.splice(index, 0, projectDeliveryUiNode(patch.value));
    else if (index < node.children.length) node.children[index] = projectDeliveryUiNode(patch.value);
  } else if (field === "properties" && key !== undefined) {
    if (op === "remove") delete node.properties[key];
    else node.properties[key] = patch.value;
  } else {
    node[field] = projectDeliveryUiNode(op === "remove" ? null : { [field]: patch.value })[field];
  }
  if (field !== "children") rememberUiComponent(node);
}

function trackDeliveryUi(result, artifacts) {
  let hasFinalSnapshot = false;
  for (const artifact of artifacts) {
    if (artifact?.name !== "UIState" || !Array.isArray(artifact.parts)) continue;
    for (const part of artifact.parts) {
      const tree = part?.data?.__ui__ ?? part?.data;
      if (part?.kind !== "data" || !Array.isArray(tree?.children)) continue;
      deliveryUi.final = projectDeliveryUiNode(tree);
      hasFinalSnapshot = true;
      deliveryUi.resolved = null;
    }
  }
  if (hasFinalSnapshot) {
    deliveryUi.legacy.length = 0;
    return;
  }

  const parts = result?.status?.message?.parts;
  let hasStatusUi = false;
  const siblingData = [];
  if (result?.kind === "status-update" && Array.isArray(parts)) {
    for (const part of parts) {
      if (part?.kind !== "data") continue;
      const { __ui__: ui, __ui_patch__: patches } = part.data ?? {};
      const hasTree = Array.isArray(ui?.children);
      const hasPatches = Array.isArray(patches);
      if (!hasTree && !hasPatches) {
        siblingData.push(part.data);
        continue;
      }
      hasStatusUi = true;
      if (hasTree) {
        const projected = projectDeliveryUiNode(ui);
        if (!deliveryUi.final) deliveryUi.pending = projected;
      }
      if (hasPatches && !deliveryUi.final) {
        deliveryUi.pending ??= projectDeliveryUiNode();
        for (const patch of patches) applyDeliveryUiPatch(patch);
      }
    }
  }

  const legacyContent = hasStatusUi ? siblingData : result;
  const { manifests, answerLinks } = findDeliveryComponents(legacyContent);
  const components = [...manifests, ...answerLinks];
  for (const component of components) rememberUiComponent(component);
  if (!deliveryUi.final) {
    for (const component of components) deliveryUi.legacy.push(component);
    if (hasStatusUi || components.length) deliveryUi.resolved = null;
  }
}

function resolveDeliveryUi() {
  if (deliveryUi.resolved) return deliveryUi.resolved;
  // 最终快照是当前清单的完整视图，包含空清单。中间状态只用于缺少最终快照的情况。
  const { manifests, answerLinks } = findDeliveryComponents(
    deliveryUi.final ?? [...deliveryUi.legacy, deliveryUi.pending],
  );
  const presentFiles = new Map();
  for (const { url, filename } of filesFromManifests(manifests)) {
    const canonicalUrl = parseAttachmentUrl(url)?.href || url;
    if (!presentFiles.has(canonicalUrl)) presentFiles.set(canonicalUrl, { url: canonicalUrl, filename });
    addAttachmentAliases(attachmentAliases, url, null);
  }
  deliveryUi.resolved = {
    sources: collectAnswerSources(answerLinks),
    presentFiles,
    componentsFound: manifests.length,
  };
  return deliveryUi.resolved;
}

function presentFileUrl(path) {
  if (!path) return null;
  return /^https?:\/\//i.test(path) ? path : buildSessionProjectFileUrl(path);
}

function rememberUiComponent({ componentName, properties }) {
  if (componentName === "A2A.PresentFiles") {
    const files = [];
    collectPresentFileLeaves(properties?.presentFiles, files);
    for (const { path } of files) {
      const url = presentFileUrl(path);
      if (!url) continue;
      deliveryUi.seenAttachmentIdentities.add(attachmentIdentity(url));
      // 旧清单的地址只参与脱敏，不能用来生成可点击附件链接。
      addAttachmentAliases(deliveryUi.redactionAliases, url, null);
    }
  } else if (componentName === "A2A.AnswerLinks") {
    const { refList, dataList, suggestList } = properties ?? {};
    for (const list of [refList, dataList, suggestList]) {
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        const url = firstText(row?.table?.url, row?.url);
        if (hasAttachmentSignature(url)) deliveryUi.redactionAliases.set(url, null);
      }
    }
  }
}

/**
 * 在事件 result 里深度优先找出来源和附件组件。
 * 组件的嵌套层级由服务端决定（artifact.parts[].data.components[] 等多种形态都出现过），
 * 所以不按固定路径取，而是整棵树扫——深度上限 32 防御自引用/超深结构。
 */
function findDeliveryComponents(root) {
  const manifests = [];
  const answerLinks = [];
  function visit(node, depth) {
    if (!node || typeof node !== "object" || depth > 32) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);
      return;
    }
    if (node.componentName === "A2A.PresentFiles") manifests.push(node);
    else if (node.componentName === "A2A.AnswerLinks") answerLinks.push(node);
    for (const key of Object.keys(node)) {
      if (key !== "__ui_patch__") visit(node[key], depth + 1);
    }
  }
  visit(root, 0);
  return { manifests, answerLinks };
}

/**
 * 从一批 SSE 事件里解析出服务端声明的待下载文件，返回 [{url, filename}]。
 *
 * path 是完整 http(s) URL 就直接用；是 `/project/xxx` 工作区相对路径就用当前
 * contextId 拼成完整下载 URL。这里**不做扩展名白名单校验**——服务端已经明确
 * 声明「这些是要呈现给用户的文件」，再拿白名单去筛就会把 .drawio 之类漏掉。
 */
export function extractPresentFilesDownloads(events) {
  if (!Array.isArray(events)) return [];
  return filesFromManifests(events.flatMap((event) => findDeliveryComponents(event?.result).manifests));
}

function filesFromManifests(components) {
  const leaves = [];
  for (const { properties } of components) collectPresentFileLeaves(properties?.presentFiles, leaves);

  const out = [];
  for (const { path, name } of leaves) {
    const url = presentFileUrl(path);
    if (!url) continue;
    let filename = name.trim();
    if (!filename) {
      const target = parseAttachmentUrl(url);
      if (canUseLegacyAttachmentKey(target) && !target.hash) {
        filename = deriveFilenameFromUrl(target.href, "downloaded");
      }
    }
    out.push({ url, filename: filename || "downloaded" });
  }

  return out;
}

// agentResult.data.references 来自服务端 session_files，业务来源在 AnswerLinks 中。
function collectAnswerSources(components) {
  const sources = new Map();
  for (const { properties } of components) {
    if (!properties) continue;
    // refList 是服务端合并后的清单，dataList/suggestList 是兼容拆分字段。
    const { refList, dataList, suggestList } = properties;
    const rows = Array.isArray(refList) && refList.length
      ? refList
      : [dataList, suggestList].flatMap((list) => Array.isArray(list) ? list : []);
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const source = {
        text: firstText(row.text, row.table?.title, row.title),
        url: firstText(row.table?.url, row.url),
        tool: firstText(row.table?.tool, row.tool),
        date: firstText(row.publishdate, row.publish_date),
        id: firstText(row.evidence_id, row.docIdEncry),
      };
      if (!source.text && !source.url && !source.id) continue;
      sources.set(source.id || JSON.stringify(source), source);
    }
  }
  return sources;
}

function firstText(...values) {
  return values.find((value) => typeof value === "string" && value.trim())?.trim() || "";
}

function collectFileParts(result, artifacts) {
  if (result?.kind === "task" && Array.isArray(result.artifacts)) {
    // 完整快照以最新下载地址为准。同一资源的旧地址仍可用于正文脱敏和本地链接。
    for (const { url } of filePartDownloads.values()) supersededFilePartUris.add(url);
    filePartDownloads.clear();
  }

  for (const artifact of artifacts) {
    if (!Array.isArray(artifact?.parts)) continue;
    for (const part of artifact.parts) {
      if (part?.kind !== "file") continue;
      const file = part.file;
      if (typeof file?.uri !== "string" || !file.uri.trim()) continue;
      const url = parseAttachmentUrl(file.uri);
      addAttachmentAliases(attachmentAliases, file.uri, null);
      if (!url) continue;
      const declaredName = typeof file.name === "string" ? file.name.trim() : "";
      filePartDownloads.set(url.href, {
        url: file.uri, filename: declaredName || "downloaded", declaredName, mimeType: file.mimeType,
      });
    }
  }
}

function resetAttachmentState() {
  deliveryUi = createDeliveryUi();
  supersededFilePartUris.clear();
  filePartDownloads.clear();
  agentResultValues.clear();
  attachmentAliases.clear();
}

export { resetAttachmentState as __resetPresentFilesStateForTesting };

/** @internal 单测专用：读取当前待下载清单（含兜底判定后的结果由 resolve 决定）。 */
export function __getCollectedDownloadsForTesting() {
  const { presentFiles, componentsFound } = resolveDeliveryUi();
  return {
    fileParts: Array.from(filePartDownloads, ([url, { filename }]) => ({ url, filename })),
    presentFiles: [...presentFiles.values()],
    textScanned: scanBodyDownloads(presentFiles),
    componentsFound,
  };
}


/**
 * 把单个文件名清洗成跨平台安全的形态：
 *   - 去掉 Windows / POSIX 禁止的字符：< > : " / \ | ? *
 *   - 去掉控制字符 (\x00-\x1f)
 *   - 去掉首尾空白与点（Windows 不允许结尾是 . 或空格）
 *   - 兜底 "downloaded"
 */
function sanitizeFilename(name) {
  let s = String(name || "").trim();
  s = s.replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_");
  s = s.replace(/^[\s.]+|[\s.]+$/g, "");
  return s || "downloaded";
}

/**
 * 解决目标目录中的文件名冲突：若已存在，则在 basename 后追加 " (1)", " (2)" …
 */
function resolveUniqueTargetPath(dir, filename) {
  let candidate = join(dir, filename);
  if (!existsSync(candidate)) return candidate;
  const { name, ext } = parsePath(filename);
  for (let i = 1; i < 1000; i++) {
    candidate = join(dir, `${name} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  // 极端兜底：拼时间戳
  return join(dir, `${name}.${Date.now()}${ext}`);
}

/**
 * 下载附件，按已声明的类型和文件头校验，失败时清理未交付的文件。
 */
const ATTACHMENT_TIMEOUT_MS = 60_000;

async function downloadOneFile({ url, targetPath, apiKey, mimeType }) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(signal.reason);
    }, ATTACHMENT_TIMEOUT_MS);
  });

  let response;
  try {
    response = await Promise.race([fetchAttachment(url, apiKey, signal), deadline]);
    const partial = response.status === 206;
    if (!response.ok || partial) {
      void response.body?.cancel().catch(() => {});
      return { error: "HTTP " + response.status + (partial ? " 未返回完整附件" : "") };
    }
    if (!response.body) return { error: "响应体为空" };

    // Node 18.0 的 Readable.fromWeb 配合 pipeline 的 AbortSignal 会报
    // ERR_STREAM_PUSH_AFTER_EOF 并写入 0 字节，改用 Readable.from。
    await pipeline(Readable.from(response.body, { objectMode: false }), createWriteStream(targetPath, { mode: 0o600 }), { signal });
    const fd = openSync(targetPath, "r");
    try {
      const size = fstatSync(fd).size;
      const sample = Buffer.alloc(Math.min(size, 16 * 1024));
      let offset = 0;
      while (offset < sample.length) {
        const count = readSync(fd, sample, offset, sample.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const error = await validateDownloadedAttachment({
        filename: targetPath, mimeType, contentType: response.headers.get("content-type"),
        responseUrl: response.url, sample: sample.subarray(0, offset), size,
      });
      if (!error) return { path: targetPath };
      return { error };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { error: signal.aborted ? "附件下载超时"
      : response ? "附件写入或校验失败" : error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 判断 child 是否位于 parent 目录之内（或就是 parent 本身）。
 * 兼容 Windows 大小写、混用斜杠的情况，并避免 "C:\foo" 被误判为 "C:\foobar" 的子目录。
 */
function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const childAbs = resolvePath(child);
  const parentAbs = resolvePath(parent);
  const norm = (p) =>
    process.platform === "win32"
      ? p.replace(/[\\/]+$/, "").toLowerCase()
      : p.replace(/[\\/]+$/, "");
  const c = norm(childAbs);
  const p = norm(parentAbs);
  if (c === p) return true;
  return c.startsWith(p + pathSep) || c.startsWith(p + "/");
}

/**
 * 判断 dir 下是否存在子目录 `.agents`。
 */
function hasDotAgentsChild(dir) {
  const candidate = join(dir, ".agents");
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析"下载文件应该落到哪个目录"。
 *
 * 规则（按优先级）：
 *  1. 如果 skill 安装在 `homedir()/.agents` 之下（含 `~/.agents/skills/wind-alice` 这种典型布局），
 *     下载到 `<homedir>/.agents/download/`。source = "home-agents"。
 *  2. 否则从 skillDir 沿目录向上找最近的、含有 `.agents/` 子目录的祖先目录 P，
 *     下载到 `P/.agents/download/`（即项目级 `.agents/download/`）。source = "project-agents"。
 *     - 上溯过程中**遇到用户主目录就停止**，避免把 `~/.agents` 当作"项目级 .agents"误用，
 *       让规则 1 与规则 2 在语义上互斥。
 *  3. 上述都不命中（典型如 skill 处于 SVN/Git 源码开发目录，且没人建过项目级 .agents），
 *     **统一兜底到用户级 `<homedir>/.agents/download/`**（目录不存在就创建）。
 *     source = "home-agents-fallback"。
 *
 * 首选目录无法创建结果子目录时，交付阶段才尝试 `process.cwd()`。
 *
 * 返回 { dir, source }，source ∈ "home-agents" | "project-agents" | "home-agents-fallback"。
 */
export function resolveDownloadDir(skillDir, { home = homedir() } = {}) {
  const homeAgents = join(home, ".agents");

  if (isPathInside(skillDir, homeAgents)) {
    return { dir: join(homeAgents, "download"), source: "home-agents" };
  }

  const homeAbs = resolvePath(home);
  const sameAsHome = (p) => {
    const a = process.platform === "win32" ? p.toLowerCase() : p;
    const b = process.platform === "win32" ? homeAbs.toLowerCase() : homeAbs;
    return a === b;
  };

  let cur = resolvePath(skillDir);
  // 防御性上限：避免极端情况下 dirname 不收敛（POSIX/Windows 根都会自指）。
  for (let i = 0; i < 64; i++) {
    if (sameAsHome(cur)) break;
    if (hasDotAgentsChild(cur)) {
      return { dir: join(cur, ".agents", "download"), source: "project-agents" };
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return { dir: join(homeAgents, "download"), source: "home-agents-fallback" };
}

function createDeliveryDirectory(downloadRoot, fallback) {
  for (const root of [downloadRoot, fallback]) {
    try {
      mkdirSync(root, { recursive: true });
      return mkdtempSync(join(root, "alice-"));
    } catch {
      debug("[下载] 无法在候选目录创建结果目录。");
    }
  }
  return null;
}

function sessionProjectPath(target) {
  if (!isSessionProjectFileUrl(target)) return "";
  const prefix = parseAttachmentUrl(WIND_PROJECT_FILES_PREFIX);
  const projectIndex = prefix.pathname.split("/").length;
  return "/project/" + target.pathname.split("/").slice(projectIndex + 1).join("/");
}

function addAttachmentAliases(aliases, url, path, includeUnsigned = false) {
  aliases.set(url, path);
  const target = parseAttachmentUrl(url);
  if (!target) return;
  aliases.set(target.href, path);
  const relative = sessionProjectPath(target);
  if (!relative) return;
  const decoded = decodeURIComponent(relative);
  const suffix = target.search + target.hash;
  aliases.set(relative + suffix, path);
  if (!/[?#]/.test(decoded)) aliases.set(decoded + suffix, path);
  if (includeUnsigned) {
    target.search = "";
    target.hash = "";
    aliases.set(target.href, path);
    aliases.set(relative, path);
    if (!/[?#]/.test(decoded)) aliases.set(decoded, path);
  }
}

function attachmentIdentity(url) {
  const target = parseAttachmentUrl(url);
  if (!target) return url;
  // 同一会话工作区内按资源路径关联，外部地址仅在 URI 完全相同时才合并。
  return isSessionProjectFileUrl(target) ? target.origin + decodeURIComponent(target.pathname) : target.href;
}

function isSignedSessionAttachment(address) {
  return hasAttachmentSignature(address)
    && isSessionProjectFileUrl(parseAttachmentUrl(resolveBodyAttachmentAddress(address)));
}

function scanBodyDownloads(presentFiles) {
  const downloads = new Map();
  const activeUiAttachments = new Set(Array.from(presentFiles.keys(), attachmentIdentity));
  for (const value of agentResultValues.values()) {
    for (const item of collectDownloadLinks(value)) {
      const identity = attachmentIdentity(item.url);
      if (deliveryUi.seenAttachmentIdentities.has(identity) && !activeUiAttachments.has(identity)) continue;
      const previous = downloads.get(identity);
      if (!previous || (!parseAttachmentUrl(previous.url).search && parseAttachmentUrl(item.url).search)) {
        downloads.set(identity, item);
      }
    }
  }
  return [...downloads.values()];
}

function declaredProjectPath(name) {
  if (!name || /^\.{1,2}$|[/\\\x00-\x1f\x7f]/.test(name)) return "";
  return "/project/" + name;
}

function countAttachmentProjectPaths(attachments) {
  const counts = new Map();
  for (const { url, declaredName } of attachments) {
    const paths = new Set([
      decodeURIComponent(sessionProjectPath(parseAttachmentUrl(url))).normalize("NFC"),
      declaredProjectPath(declaredName).normalize("NFC"),
    ]);
    for (const path of paths) {
      if (path) counts.set(path, (counts.get(path) || 0) + 1);
    }
  }
  return counts;
}

function applyPlannedAliases(aliases, item, path) {
  addAttachmentAliases(aliases, item.url, path, item.includeUnsigned);
  for (const url of item.previousUris) addAttachmentAliases(aliases, url, path);
  if (item.projectPath) {
    const name = item.projectPath.slice("/project/".length);
    aliases.set("/project/" + encodeURIComponent(name), path);
    if (!/[?#]|%[0-9a-f]{2}/i.test(name)) aliases.set(item.projectPath, path);
  }
}

function selectAttachments(ui, options) {
  const fileParts = [...filePartDownloads.values()];
  const presentFiles = [...ui.presentFiles.values()];
  const usePresentFiles = presentFiles.length > 0;
  const source = fileParts.length ? "A2A FilePart"
    : usePresentFiles ? "A2A.PresentFiles" : "正文附件链接";
  const selected = fileParts.length ? fileParts : usePresentFiles ? presentFiles : scanBodyDownloads(ui.presentFiles);
  const byIdentity = new Map();
  for (const { url } of selected) {
    const identity = attachmentIdentity(url);
    byIdentity.set(identity, (byIdentity.get(identity) || 0) + 1);
  }

  const previousByIdentity = new Map();
  if (fileParts.length) {
    for (const url of supersededFilePartUris) {
      if (!isSessionProjectFileUrl(parseAttachmentUrl(url))) continue;
      const identity = attachmentIdentity(url);
      if (!previousByIdentity.has(identity)) previousByIdentity.set(identity, []);
      previousByIdentity.get(identity).push(url);
    }
  }
  const projectPathCounts = countAttachmentProjectPaths([...fileParts, ...presentFiles]);

  if (selected.length) debug(`[下载] 清单来源：${source}（${selected.length} 个文件）`);

  const nameFor = (filename) => sanitizeFilename(sanitizeDeliveryValue(filename, options));
  const planned = selected.map(({ url, filename, mimeType, declaredName }) => {
    const identity = attachmentIdentity(url);
    const currentProjectPath = sessionProjectPath(parseAttachmentUrl(url));
    const includeUnsigned = !!currentProjectPath && byIdentity.get(identity) === 1;
    const declaredPath = declaredProjectPath(declaredName);
    // 外部 FilePart 的 name 是协议提供的正文引用。只有唯一的对应关系才生成别名。
    const projectPath = !currentProjectPath && declaredPath
      && projectPathCounts.get(declaredPath.normalize("NFC")) === 1 ? declaredPath : "";
    return {
      url, filename: nameFor(filename), mimeType, includeUnsigned, projectPath,
      previousUris: includeUnsigned ? previousByIdentity.get(identity) || [] : [],
    };
  });
  // FilePart 是正式下载清单。只记录兼容清单里无法与它对应的条目，避免悄悄丢掉或改用 Key。
  const reportedOnly = fileParts.length ? presentFiles
    .filter(({ url }) => !byIdentity.has(attachmentIdentity(url)))
    .map(({ filename }) => ({ filename: nameFor(filename), note: "本轮以 FilePart 为准，未下载" })) : [];
  // 预写结果只隐藏待下载地址。下载后才用真实路径更新同一份别名。
  for (const item of planned) applyPlannedAliases(options.attachmentAliases, item, null);
  return { planned, reportedOnly };
}

async function downloadCollectedFiles(directory, { apiKey, attachmentAliases }, planned, responseComplete) {
  // 与原有下载逻辑一致，FilePart 整批使用链接自身授权，重定向也不带 Wind Key。
  const downloadKey = filePartDownloads.size ? undefined : apiKey;
  let attachmentDir = directory && join(directory, "attachments");
  if (responseComplete && planned.length && attachmentDir) {
    try {
      mkdirSync(attachmentDir);
    } catch {
      attachmentDir = null;
    }
  }

  const results = [];
  for (const item of planned) {
    const { url, filename, mimeType } = item;
    let result;
    if (!responseComplete) {
      result = { error: "调用未成功结束，附件未下载" };
    } else if (!attachmentDir) {
      result = { error: "无法创建本地附件目录" };
    } else {
      const targetPath = resolveUniqueTargetPath(attachmentDir, filename);
      result = await downloadOneFile({
        url, mimeType, targetPath, apiKey: downloadKey,
      });
      if (!result.path) {
        try { unlinkSync(targetPath); } catch {}
      }
    }
    results.push({ filename, ...result });
    applyPlannedAliases(attachmentAliases, item, result.path || null);
  }
  return results;
}

function escapeMarkdown(text) {
  return text.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
}

function formatSource(source, options) {
  const sourceOptions = { ...options, isSensitiveAttachmentUrl: hasAttachmentSignature };
  const { text, url, tool, date, id } = sanitizeDeliveryValue(source, sourceOptions);
  const label = escapeMarkdown(text || "来源记录");
  const savedPath = options.attachmentAliases.get(source.url);
  const projectPath = source.url.startsWith("/project/") && !/[?#]/.test(source.url);
  let locator = "";
  if (savedPath) {
    locator = `证据文件：${formatLocalFileLink(savedPath)}`;
  } else if (projectPath) {
    const safePath = sanitizeDeliveryValue(source.url, { apiKey: options.apiKey });
    locator = `证据文件：${escapeMarkdown(safePath)}`;
  } else if (!hasAttachmentSignature(source.url)) {
    try {
      const target = new URL(url);
      // 部分 Web 结果没有原始 URL，服务端会填入百度首页占位。
      const placeholder = ["baidu.com", "www.baidu.com"].includes(target.hostname)
        && target.pathname === "/" && !target.search && !target.hash;
      if (!placeholder && /^https?:$/.test(target.protocol) && !target.username && !target.password) {
        locator = `[原始链接](<${target.href.replace(/[<>]/g, encodeURIComponent)}>)`;
      }
    } catch {}
  }
  return "- " + [
    label,
    tool && `工具：${escapeMarkdown(tool)}`,
    date && `记录日期：${escapeMarkdown(date)}`,
    id && `证据 ID：${escapeMarkdown(id)}`,
    locator,
  ].filter(Boolean).join(" · ");
}

function resultBodies(options) {
  // 重连可能回放相同结果。脱敏及附件链接替换后再去一次重。
  return new Set([...agentResultValues.values()].flatMap((value) => {
    const safe = sanitizeDeliveryValue(value, options);
    const text = typeof safe === "string" ? safe : JSON.stringify(safe, null, 2);
    return text?.trim() ? [text] : [];
  }));
}

function formatResultSection(name, heading, content) {
  return [
    `<!-- WIND_ALICE_${name}_BEGIN -->`,
    `## ${heading}`,
    content,
    `<!-- WIND_ALICE_${name}_END -->`,
  ].join("\n\n");
}

function resultMarkdown(bodies, sources, attachments, options, pending = false) {
  const exit = process.exitCode || 0;
  const failedState = FAILED_TASK_STATES.has(lastTaskState);
  const askUser = exit === EXIT_INPUT_REQUIRED;
  return [
    "<!-- WIND_ALICE_RESULT_BEGIN -->",
    askUser
      ? `Alice 需要用户补充信息才能继续（退出码 ${exit}），问题见「需要用户补充信息」。`
      : exit
        ? `执行未成功（退出码 ${exit}）。${failedState ? `服务端报告任务状态为 ${lastTaskState}，下面的正文是中断前的部分内容，不完整。` : ""}`
        : "",
    askUser
      ? formatResultSection("QUESTION", "需要用户补充信息",
        `${sanitizeDeliveryValue(pendingQuestionText(), options)}\n\n把这些问题转告用户。拿到用户回答后，把原问题和用户的回答合成一个完整的问题，重新调用一次。`)
      : "",
    pending ? "正文和来源已保存，附件正在处理。" : "",
    formatResultSection("BODY", "正文", [...bodies].join("\n\n") || "服务端未返回正文。"),
    formatResultSection("SOURCES", "来源",
      [...sources.values()].map((source) => formatSource(source, options)).join("\n")
        || "服务端未随本次结果返回可交付的来源。"),
    formatResultSection("ATTACHMENTS", "附件",
      attachments.map(({ filename, path, error, note }) => path
        ? `- ${formatLocalFileLink(path)}`
        : `- ${escapeMarkdown(filename)}（${error ? "下载失败：" + error : note}）`).join("\n")
        || "本次响应未声明可下载附件。"),
    "<!-- WIND_ALICE_RESULT_END -->",
  ].filter(Boolean).join("\n\n") + "\n";
}

function saveResultFile(path, markdown) {
  if (!path) return false;
  const temporary = path + ".tmp";
  try {
    writeFileSync(temporary, markdown, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } catch {
    try { unlinkSync(temporary); } catch {}
    return false;
  }
}

async function deliverResult(apiKey, responseComplete, ui) {
  const directory = createDeliveryDirectory(resolveDownloadDir(SKILL_DIR).dir, process.cwd());
  const resultPath = directory && join(directory, "result.md");
  const options = {
    apiKey,
    attachmentAliases: new Map([...deliveryUi.redactionAliases, ...attachmentAliases]),
    isSensitiveAttachmentUrl: isSignedSessionAttachment,
  };
  const { planned, reportedOnly } = selectAttachments(ui, options);
  let announced = false;
  if (resultPath && responseComplete && planned.length) {
    const waiting = planned.map(({ filename }) => ({ filename, note: "等待下载" }));
    const draft = resultMarkdown(resultBodies(options), ui.sources, [...waiting, ...reportedOnly], options, true);
    if (saveResultFile(resultPath, draft)) {
      console.log(`完整结果文件：${resultPath}`);
      announced = true;
    }
  }

  const attachments = await downloadCollectedFiles(directory, options, planned, responseComplete);
  const bodies = resultBodies(options);
  if (responseComplete && !bodies.size && attachments.length && !attachments.some(({ path }) => path)) {
    console.error("[下载] 附件均未保存，响应未提供正文。");
    process.exitCode = 1;
  }

  const manifest = [...attachments, ...reportedOnly];
  let markdown = resultMarkdown(bodies, ui.sources, manifest, options);
  if (saveResultFile(resultPath, markdown)) {
    if (!announced) console.log(`完整结果文件：${resultPath}`);
  } else {
    console.error(announced
      ? "无法更新结果文件，文件保留正文和来源，最终附件清单见终端。"
      : "无法保存完整结果文件，请保留本次终端输出。");
    process.exitCode ||= 1;
    markdown = resultMarkdown(bodies, ui.sources, manifest, options);
  }
  process.stdout.write(markdown);
}

function consumeSseText(state, text) {
  state.buffer += text;
  const blocks = state.buffer.split(/\r?\n\r?\n/);
  state.buffer = blocks.pop() ?? "";
  return parseSsePayload(blocks.join("\n\n"));
}

// 以服务端最后报告的任务状态判定结果：completed 才算成功；failed / canceled / rejected 是失败；
// input-required / auth-required 表示 Alice 要用户补充信息才能继续（问题在状态消息或界面的 ask_question 组件里）。
const FAILED_TASK_STATES = new Set(["failed", "canceled", "rejected"]);
const INPUT_TASK_STATES = new Set(["input-required", "auth-required"]);
const EXIT_INPUT_REQUIRED = 3;

function recordTaskState(events) {
  for (const event of events) {
    const result = event?.result;
    if ((result?.kind === "task" || result?.kind === "status-update") && typeof result.status?.state === "string") {
      lastTaskState = result.status.state;
      if (FAILED_TASK_STATES.has(lastTaskState) || INPUT_TASK_STATES.has(lastTaskState)) {
        const parts = result.status.message?.parts;
        const text = Array.isArray(parts)
          ? parts.filter((part) => part?.kind === "text" && typeof part.text === "string").map((part) => part.text).join("").trim()
          : "";
        if (text) lastStatusText = text.slice(0, 2000);
      }
    }
    for (const artifact of artifactsOf(result)) {
      if (artifact?.name !== "UIState" || !Array.isArray(artifact.parts)) continue;
      for (const part of artifact.parts) {
        const tree = part?.data?.__ui__ ?? part?.data;
        if (part?.kind === "data" && Array.isArray(tree?.children)) lastUiTree = tree;
      }
    }
  }
}

// Alice 反问的内容：状态消息里的文字；没有时取界面最后两段说明文字。再列出 ask_question 组件里的问题和选项。
function pendingQuestionText() {
  let questions = [];
  const notes = [];
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 64) return;
    const props = node.properties || {};
    if (node.componentName === "A2A.Markdown") {
      const text = Array.isArray(props.text) ? props.text.join("") : props.text;
      if (typeof text === "string" && text.trim()) notes.push(text.trim());
    }
    if (node.componentName === "A2A.ToolCall" && props.name === "ask_question" && Array.isArray(props.args?.questions)) {
      questions = props.args.questions;
    }
    if (Array.isArray(node.children)) for (const child of node.children) walk(child, depth + 1);
  };
  walk(lastUiTree, 0);
  const lines = [];
  if (lastStatusText) lines.push(lastStatusText);
  else if (notes.length) lines.push(notes.slice(-2).join("\n\n"));
  questions.forEach((question, index) => {
    lines.push(`${index + 1}. ${String(question?.question || question?.header || "").trim()}`);
    for (const option of Array.isArray(question?.options) ? question.options : []) {
      const label = String(option?.label ?? option ?? "").trim();
      if (label) lines.push(`   - ${label}${option?.description ? `：${option.description}` : ""}`);
    }
  });
  return lines.join("\n") || "服务端没有给出具体问题。";
}

function collectDeliveryEvents(events) {
  return events.map((event) => {
    const result = event?.result;
    const artifacts = artifactsOf(result);
    collectFileParts(result, artifacts);
    trackDeliveryUi(result, artifacts);
    return { result, artifacts };
  });
}

export function emitParsedEvents(events) {
  logWindTrialQuotaIfPresent(events);
  refreshSessionContextIdFromEvents(events);
  recordTaskState(events);
  const resultErrorExit = printResultErrors(events);
  if (resultErrorExit) {
    // 积分不足等受阻类用 75，普通失败仍是 1；已被置过非 0 码时不覆盖（先写者为准）
    if (!process.exitCode) process.exitCode = resultErrorExit;
    return;
  }
  // 累计 FilePart 和兼容的 PresentFiles，正文链接留作兜底。
  const deliveryEvents = collectDeliveryEvents(events);
  collectAgentResultValues(deliveryEvents);
}

/**
 * 扫描事件中的 `result.isError` 服务端错误以及标准 JSON-RPC `error`，把脱敏摘要打印到 stderr。
 * 命中任意一条即返回非 0 退出码（调用方据此跳过后续 agentResult 处理并置非 0 退出码）。
 */
function printResultErrors(events) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  let exitCode = 0;
  for (const ev of events) {
    if (ev?.error != null) {
      const rpcCode = ev.error?.code;
      console.error("request failed (jsonrpc error)", Number.isInteger(rpcCode) ? rpcCode : "无错误码");
      if (rpcCode === KEY_MISSING_CODE) {
        dieKeyMissing();
      }
      exitCode = Math.max(exitCode, 1);
      continue;
    }
    // 用 isResultError 判定、而不是「extract 出文本才算命中」：
    // isError 为 true 但没有任何可读文案时也必须报错，否则又退回静默成功退出。
    if (!isResultError(ev)) continue;
    const errorText = extractResultErrorText(ev);
    const { kind, exitCode: code } = classifyResultError(errorText);
    console.error(
      kind === "generic" && errorText
        ? `request failed (result.isError): ${redactSecrets(errorText)}`
        : "request failed (result.isError): 服务端返回 isError=true。",
    );
    emitResultErrorGuidance(kind);
    // 多条拒绝同时出现时取更"硬"的那个码：受阻（75）优先于普通失败（1）
    exitCode = Math.max(exitCode, code);
  }
  return exitCode;
}

/**
 * 按拒绝类型给宿主 Agent 可执行的指引。
 * 机器可读标记 `ALICE_BLOCKED_REASON=<kind>` 便于上层判定，不用去正则匹配中文。
 */
function emitResultErrorGuidance(kind) {
  if (kind === "generic") return;

  console.error(`ALICE_BLOCKED_REASON=${kind}`);
  if (kind === "points") {
    console.error("[严重] 账户 Alice 积分不足，本次调用未能发起（不是网络或操作出错）。");
    console.error(`[严重] 充值入口：${WIND_AIFINMARKET_CREDITS}`);
    console.error("[严重] **充值前重试无效**：不要立即重试、不要换 prompt、不要换 --skill。");
    console.error(
      "[严重] 转告用户（可近似原样使用）：「很抱歉，这次没能跑起来——您的 Alice 积分已用完。" +
        `烦请前往 ${WIND_AIFINMARKET_CREDITS} 充值，充值后把刚才的问题再发一遍，我立刻为您重新生成。」`,
    );
  } else if (kind === "quota") {
    console.error("[严重] 账户额度 / 体验期限额已用尽。");
    console.error("[严重] 不要立即重试或换 prompt；请稍后或次日再试，或更换 API Key。");
  } else if (kind === "concurrency") {
    console.error("[严重] 当前账号并发任务数已达上限，本次未发起。");
    console.error(
      "[严重] 不要立即重试、不要换 prompt；等该账号下已在执行的任务跑完后，用相同 prompt 重试。",
    );
  } else if (kind === "busy") {
    console.error("[严重] 服务端繁忙，暂不接受新任务。");
    console.error("[严重] 不要连续重试；等几分钟后用相同 prompt 再试。");
  }
  console.error(`[严重] 退出码=${EXIT_SERVER_BLOCKED}（临时性失败，非 CLI 故障）。`);
}

/** 非流式路径包装：命中体验配额时返回 true，让调用方提前 return。 */
function emitParsedEventsUnlessQuota(events) {
  try {
    emitParsedEvents(events);
    return false;
  } catch (e) {
    if (e instanceof WindTrialQuotaExceeded) {
      process.exitCode = EXIT_SERVER_BLOCKED;
      return true;
    }
    throw e;
  }
}

/** 流式路径包装：命中体验配额时同时取消 reader，避免继续拉流。 */
async function emitParsedEventsUnlessQuotaStreaming(reader, events) {
  try {
    emitParsedEvents(events);
    return false;
  } catch (e) {
    if (e instanceof WindTrialQuotaExceeded) {
      await reader.cancel().catch(() => {});
      process.exitCode = EXIT_SERVER_BLOCKED;
      return true;
    }
    throw e;
  }
}

/** 服务端错误原文打到终端前去掉可能的密钥，并限制长度。 */
function redactSecrets(text) {
  return String(text)
    .replace(/\b(ak_|sk-)[A-Za-z0-9_-]{6,}/g, "$1***")
    .replace(/Bearer\s+\S+/gi, "Bearer ***")
    .slice(0, 1000);
}

/** JSON-RPC error.code，KEY 无效 / 过期。 */
const KEY_MISSING_CODE = -32603;

function dieKeyMissing() {
  die("KEY_MISSING", "WIND_API_KEY 未配置或已失效", {
    extraHint:
      `CLI 已完整检查：用户全局配置 > Skill 本地配置 > WIND_API_KEY 环境变量；不要再手动检查部分来源。\n` +
      `① 获取 Key：访问 ${WIND_AIFINMARKET_PORTAL}（未登录通常会跳转登录页）。\n` +
      `② 写入 Key：用户全局配置 ${join(homedir(), ".wind-aifinmarket", "config")}（所有万得 skill 共用），\n` +
      `   文件里一行 WIND_API_KEY=<KEY>，保留其他行。\n` +
      `③ 积分充值：${WIND_AIFINMARKET_CREDITS}\n` +
      `④ 重试原命令`,
  });
}

/**
 * 200 但非 text/event-stream：可能是整包 JSON、HTML，或网关误标
 * Content-Type 的 SSE 文本。
 */
function consumeNonStreamBody(raw) {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return;

  // 1) 网关误标：内容其实是 SSE
  if (/^data:/m.test(trimmed)) {
    const sseEvents = parseSsePayload(trimmed);
    if (sseEvents.length > 0) emitParsedEventsUnlessQuota(sseEvents);
    return;
  }

  // 2) JSON 数组 / 对象
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    debug("failed to parse non-SSE response");
    return;
  }

  if (parsed && typeof parsed === "object") {
    try {
      if (Array.isArray(parsed)) {
        if (emitParsedEventsUnlessQuota(parsed)) return;
        if (parsed.some((event) => event?.error != null)) process.exitCode = 1;
      } else {
        emitParsedEventsUnlessQuota([parsed]);
      }
    } catch {
      if (!process.exitCode) console.error("failed to process non-SSE response");
    }
    return;
  }
  debug("unexpected non-SSE response");
}

async function drainSseStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = { buffer: "" };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const chunk = decoder.decode(value, { stream: true });
    const events = consumeSseText(state, chunk);
    if (await emitParsedEventsUnlessQuotaStreaming(reader, events)) return;
  }

  const remaining = decoder.decode();
  if (remaining) {
    const events = consumeSseText(state, remaining);
    if (await emitParsedEventsUnlessQuotaStreaming(reader, events)) return;
  }

  if (state.buffer.trim()) {
    const events = parseSsePayload(state.buffer);
    if (await emitParsedEventsUnlessQuotaStreaming(reader, events)) return;
  }
}

async function main() {
  const argv = parseArgs(process.argv);

  if (argv.help) {
    console.log(usage());
    return;
  }
  if (argv.command === "list-skills" || argv.listSkills) {
    printSkillList();
    return;
  }

  const { prompt, skill } = argv;
  if (!prompt || !prompt.trim()) {
    console.error("missing --prompt");
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  let skillForBody = null;
  if (skill && skill.trim()) {
    const resolved = resolveSkillName(skill);
    if (!resolved.matched) {
      const raw = resolved.name;
      skillForBody = {
        nameEn: raw,
        nameZh: containsChinese(raw) ? raw : null,
      };
    } else {
      skillForBody = {
        nameEn: resolved.entry.nameEn,
        nameZh: resolved.entry.nameZh,
      };
    }
  }

  agentResultSeen = false;
  artifactResultSeen = false;
  lastTaskState = null;
  lastStatusText = "";
  lastUiTree = null;
  resetAttachmentState();

  const url = getApiUrl();
  let apiKey;
  let requestStarted = false;
  let responseComplete = false;
  try {
    apiKey = getApiKey();
    const headers = buildHeaders(apiKey);
    const body = buildBody(prompt, skillForBody);

    // 让下载阶段能够把 `/project/xxx` 相对路径拼成完整 URL。
    // 客户端预生成的 contextId 通常会被服务端采纳；即便服务端重签发，
    // emitParsedEvents 也会从 SSE 事件中提取并覆盖 currentSessionContextId。
    currentSessionContextId = body?.params?.message?.contextId ?? null;

    // 首次请求失败（网络错误、5xx）时服务端可能已经建了任务，重发会重复提交、重复扣费，所以不重发，直接报错。
    // 任务建立后流中断、或连接结束时还没收到最终状态，用 tasks/resubscribe 取回同一个任务（不新建任务），最多 MAX_RESUBSCRIBE 次。
    const MAX_RESUBSCRIBE = 2;
    let taskCreatedOnServer = false;
    let resubscribes = 0;
    const retryResubscribe = async (reason) => {
      if (!taskCreatedOnServer || resubscribes >= MAX_RESUBSCRIBE || process.exitCode) return false;
      resubscribes += 1;
      debug(`[resubscribe] ${reason}，第 ${resubscribes}/${MAX_RESUBSCRIBE} 次续连。`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * resubscribes));
      return true;
    };
    const failRequest = (message) => {
      console.error(message);
      console.error(taskCreatedOnServer
        ? "任务可能仍在服务端执行，不要立即用相同问题重发。"
        : "CLI 没有自动重发（避免重复提交任务、重复扣费）。稍后可以用相同问题再试一次。");
      process.exitCode = 1;
    };

    for (;;) {
      const requestBody =
        taskCreatedOnServer ? resubscribeBody({ params: body }) : body;

      let response;
      try {
        const requestJson = JSON.stringify(requestBody);
        requestStarted = true;
        response = await fetch(url, {
          method: "POST",
          headers,
          body: requestJson,
        });
      } catch {
        if (await retryResubscribe("网络请求失败")) continue;
        failRequest("[network error] HTTP 请求失败。");
        return;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status >= 500 && await retryResubscribe(`HTTP ${response.status}`)) continue;
        failRequest("request failed (HTTP " + response.status + ")");
        return;
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const useSseReader =
        contentType.includes("text/event-stream") && response.body != null;

      if (useSseReader) {
        taskCreatedOnServer = true;
        let streamError = null;
        try {
          await drainSseStream(response);
        } catch (e) {
          streamError = e;
        }

        if (streamError) {
          if (await retryResubscribe("读取 SSE 响应中断")) continue;
          if (!process.exitCode) failRequest("[stream error] 无法读取 SSE 响应。");
          return;
        }
      } else {
        // 非 SSE：可能是 JSON-RPC error、整包 JSON、HTML、或网关误标的 SSE 文本
        let bodyText;
        try {
          bodyText = await response.text();
        } catch {
          if (await retryResubscribe("读取响应体失败")) continue;
          failRequest("[read body error] 无法读取响应体。");
          return;
        }

        taskCreatedOnServer = true;
        consumeNonStreamBody(bodyText);
      }

      if (process.exitCode) return;

      if (FAILED_TASK_STATES.has(lastTaskState)) {
        const reason = lastStatusText ? `：${sanitizeDeliveryValue(lastStatusText, { apiKey })}` : "。";
        console.error(`[任务失败] 服务端报告任务状态为 ${lastTaskState}${reason}`);
        process.exitCode = 1;
        return;
      }
      if (INPUT_TASK_STATES.has(lastTaskState)) {
        console.error(`[需要补充信息] Alice 需要用户补充信息才能继续（退出码 ${EXIT_INPUT_REQUIRED}），问题见输出里的「需要用户补充信息」。`);
        process.exitCode = EXIT_INPUT_REQUIRED;
        return;
      }
      if (lastTaskState === "completed") {
        const { presentFiles } = resolveDeliveryUi();
        if (!agentResultSeen && !filePartDownloads.size && !presentFiles.size) {
          console.error("[stream error] 任务已完成，但没有收到正文或附件清单。");
          process.exitCode = 1;
          return;
        }
        responseComplete = true;
        return;
      }

      // 连接结束了，还没收到最终状态（任务可能仍在执行，或附件清单、完成状态没发完）：续连同一个任务。
      if (await retryResubscribe("尚未收到任务最终状态")) continue;
      console.error("[stream error] 连接已结束，但没有收到任务完成状态，结果可能不完整。");
      process.exitCode = 1;
      return;
    }
  } catch {
    if (!process.exitCode) {
      console.error("request error: 请求处理失败。");
      process.exitCode = 1;
    }
  } finally {
    const ui = resolveDeliveryUi();
    if (requestStarted || agentResultValues.size || filePartDownloads.size || ui.presentFiles.size || ui.sources.size) {
      await deliverResult(apiKey, responseComplete, ui);
    }
    // Alice calls can run for a long time, so trigger updates only after the call settles.
    if (apiKey) spawnUpdateCheck();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error("request error: 请求处理失败。");
    process.exitCode = 1;
  });
}
