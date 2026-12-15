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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname, parse as parsePath, resolve as resolvePath, sep as pathSep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_API_URL = "https://mcp.windalice.com/skills/alice";
const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // .../alice-experts
const WIND_AIFINMARKET_PORTAL = "https://market.windalice.com/#/user/overview";
const WIND_AIFINMARKET_CREDITS = "https://market.windalice.com/#/user/credits";

// 服务端在 agentResult 中给出的 `/project/xxx` 是 Alice 工作区相对路径，需要拼成
// 完整下载 URL 才能由 CLI 自动拉取：
//   ${WIND_PROJECT_FILES_PREFIX}<contextId>/project/<filename>
// 其中 contextId 取自本次请求体里 `params.message.contextId`。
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
      throw new WindTrialQuotaExceeded();
    }
  }
}

// ============================================================================
// Alice 专家清单（共 6 位专家，集中维护于 alice-experts 单一包内）
// ============================================================================
// 与常规技能（Skills）不同，专家的 A2A 协议约定如下：
// 1. features.promptPrefix = false：正文 text 不拼接「使用「...」技能：」前缀，
//    用户提问原话直接透传给服务端，保持最原汁原味的研究意图；
// 2. 在 parts[1].data 中显式指定 `activeSubAgent: expert.activeSubAgent`，
//    服务端接收后直接路由给对应的专家 Agent 执行；
// 3. 同时支持 --expert 显式指定，以及结合提问关键词做智能自动识别。
// ============================================================================

export const KNOWN_EXPERTS = [
  {
    activeSubAgent: "economic-research",
    slug: "alice-economic-research-expert",
    alias: "aecr",
    nameZh: "经济研究专家",
    nameEn: "Economic Research Expert",
    descZh:
      "面向宏观经济与行业研究，围绕数据变化、政策信号与财经事件，梳理区域差异、关键驱动、传导路径与周期位置。识别预期差与共识变化，研判经济方向及行业影响，输出证据可追溯的研究报告、PPT或看板。",
    descEn:
      "An economic research expert for macro-economy and industry research. It organises regional differences, key drivers, transmission paths and cycle positioning around data changes, policy signals and financial events, identifies expectation gaps and shifts in institutional consensus, and delivers well-evidenced reports, PPT decks and economic dashboards.",
    promptExample: "帮我整理美国本周公布的主要经济数据和下周的公布日程",
    tags: ["经济数据解读", "央行政策分析", "区域经济比较"],
    keywords: [
      "经济研究",
      "宏观经济",
      "宏观数据",
      "经济数据",
      "央行政策",
      "货币政策",
      "财政政策",
      "加息",
      "降息",
      "美联储",
      "CPI",
      "PPI",
      "PMI",
      "GDP",
      "社融",
      "周期位置",
      "区域经济",
      "卖方共识",
      "预期差",
    ],
    aliases: [
      "经济研究",
      "宏观研究",
      "宏观经济专家",
      "经济专家",
      "宏观专家",
      "宏观分析",
      "economic research",
      "economic-research",
      "aecr",
      "alice-economic-research-expert",
    ],
  },
  {
    activeSubAgent: "equity-deep-research-agent",
    slug: "alice-equity-research-expert",
    alias: "aere",
    nameZh: "个股研究专家",
    nameEn: "Equity Research Expert",
    descZh:
      "面向二级市场的个股研究搭档，围绕公司基本面、财报与事件、估值位置及可证伪投资逻辑，形成有证据、有反方观点、可持续跟踪的研究判断，并交付带真实数据图表与来源的报告。",
    descEn:
      "An equity research partner for secondary-market investors. It builds evidence-backed, falsifiable investment views around company fundamentals, earnings and events, valuation positioning and counter-arguments, and delivers reports with real data charts and cited sources.",
    promptExample: "做一份英伟达（NVDA.O）的中报前瞻",
    tags: ["个股深研", "基本面分析", "商业模式"],
    keywords: [
      "个股研究",
      "个股深研",
      "基本面",
      "中报前瞻",
      "年报点评",
      "财报分析",
      "财报深研",
      "估值位置",
      "可证伪",
      "反方观点",
      "商业模式",
      "竞争壁垒",
      "业绩拆解",
      "个股投资逻辑",
      "股票研究",
    ],
    aliases: [
      "个股研究",
      "个股深研",
      "个股专家",
      "个股深度研究",
      "股票研究专家",
      "个股分析",
      "equity research",
      "equity-deep-research",
      "equity-deep-research-agent",
      "aere",
      "alice-equity-research-expert",
    ],
  },
  {
    activeSubAgent: "industry-research",
    slug: "alice-industry-research-expert",
    alias: "aeir",
    nameZh: "行业研究专家",
    nameEn: "Industry Research Expert",
    descZh:
      "面向股票投研团队的行业研究搭档，围绕行业、子行业、产业链环节、投资主题和突发事件，形成可验证的景气度判断、利润迁移、公司映射、风险校验与投委会级研究材料。",
    descEn:
      "An industry research partner for equity research and investment teams. It builds verifiable business cycle judgments, profit pool migrations, company mappings, risk validations, and IC-grade research materials around industries, sub-sectors, supply chain links, investment themes, and unexpected events.",
    promptExample: "从零研究低空经济行业并形成景气判断",
    tags: ["行业全景", "景气度与产业链", "公司映射"],
    keywords: [
      "行业研究",
      "产业链",
      "景气度",
      "利润池",
      "利润迁移",
      "公司映射",
      "投委会",
      "子行业",
      "供需格局",
      "行业壁垒",
      "产业周期",
      "主题投资",
      "低空经济",
      "行业格局",
    ],
    aliases: [
      "行业研究",
      "行研",
      "行业专家",
      "产业研究",
      "行业深度研究",
      "产业链研究",
      "industry research",
      "industry-research",
      "aeir",
      "alice-industry-research-expert",
    ],
  },
  {
    activeSubAgent: "market-monitoring",
    slug: "alice-market-monitoring-expert",
    alias: "amme",
    nameZh: "市场监测专家",
    nameEn: "Market Monitoring Expert",
    descZh:
      "面向金融市场与经济数据场景的智能监控预警专家，实时跟踪行情异动、债券估值偏离、公司公告、重大事件及宏观经济数据公布，提炼关键信息并分析潜在影响，及时发现风险与投资机会。",
    descEn:
      "A market monitoring and alerting expert for financial markets and economic data. It continuously tracks price moves, bond valuation deviations, company announcements, major events and macro-data releases, extracts the key changes and assesses their potential impact to surface risks and opportunities early.",
    promptExample:
      "帮我设置贵州茅台跌破20日均线提醒，并在触发后对该股进行市场调研与趋势评估分析。",
    tags: ["行情监控", "公告监控", "重大事件监控"],
    keywords: [
      "市场监测",
      "行情异动",
      "监控预警",
      "跌破",
      "突破",
      "均线提醒",
      "异动提醒",
      "公告监控",
      "重大事件监控",
      "债券估值偏离",
      "价格提醒",
      "行情监控",
      "异动预警",
    ],
    aliases: [
      "市场监测",
      "市场监控",
      "行情监控",
      "异动监控",
      "市场预警",
      "行情预警",
      "异动预警",
      "异动提醒",
      "监控预警",
      "市场监测专家",
      "market monitoring",
      "market-monitoring",
      "amme",
      "alice-market-monitoring-expert",
    ],
  },
  {
    activeSubAgent: "meeting",
    slug: "alice-meeting-expert",
    alias: "ame",
    nameZh: "会议专家",
    nameEn: "Meeting Expert",
    descZh:
      "作为你的会议专家，全程协助处理一场会议从会前到会后的关键工作，适合路演、业绩会、调研拜访等多个会议场景。",
    descEn:
      "Your meeting expert, assisting end to end with the key work of a meeting from preparation through follow-up. Suited to roadshows, earnings calls, research visits and similar settings.",
    promptExample: "未来一周有哪些上市公司业绩会召开？",
    tags: ["会前准备", "AI 参会", "会议复盘"],
    keywords: [
      "会议专家",
      "业绩会",
      "路演",
      "调研拜访",
      "AI参会",
      "会前准备",
      "会议纪要",
      "会议复盘",
      "电话会",
      "投资者交流会",
      "参会日程",
      "会议整理",
    ],
    aliases: [
      "会议专家",
      "会议助手",
      "业绩会助手",
      "路演助手",
      "参会助手",
      "会议纪要助手",
      "meeting expert",
      "meeting",
      "ame",
      "alice-meeting-expert",
    ],
  },
  {
    activeSubAgent: "advisor",
    slug: "alice-wealth-advisor",
    alias: "awa",
    nameZh: "财富管理顾问",
    nameEn: "Wealth Management Advisor",
    descZh:
      "面向投资顾问和理财师的财富管理助手，覆盖客户洞察、产品研究筛选、持仓诊断、资产配置、调仓再平衡、定投分析、保险保障与客户经营，按业务目标调用对应专业能力，在合规与客户授权边界内交付分析与方案。",
    descEn:
      "A wealth-management assistant for investment advisers and financial planners, covering client insight, product screening, portfolio diagnostics, asset allocation, rebalancing, systematic-investment analysis, insurance protection and client engagement. It invokes the right capability for the business goal and delivers analysis and plans within compliance and client-authorization boundaries.",
    promptExample: "帮我创建一个客户，持仓包含国金量化多因子A",
    tags: ["产品研究", "客户经营", "持仓诊断"],
    keywords: [
      "财富管理",
      "财富管理专家",
      "财富顾问",
      "理财师",
      "理财专家",
      "理财",
      "投资顾问",
      "客户",
      "创建客户",
      "持仓",
      "持仓包含",
      "持仓诊断",
      "客户洞察",
      "资产配置",
      "调仓",
      "再平衡",
      "定投",
      "保险保障",
      "客户经营",
      "理财方案",
      "理财建议",
      "国金量化",
    ],
    aliases: [
      "财富管理顾问",
      "财富管理专家",
      "财富顾问",
      "财富管理",
      "理财顾问",
      "理财专家",
      "投顾助手",
      "财富助手",
      "理财师助手",
      "wealth advisor",
      "wealth management advisor",
      "advisor",
      "awa",
      "alice-wealth-advisor",
    ],
  },
];

/** 归一化字符串（用于不区分大小写、空白、中划线等模糊匹配）。 */
export function normalizeExpertName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[\s\-_]+/g, "");
}

// 建立别名到 activeSubAgent 的查找表
const EXPERT_ALIAS_MAP = new Map();
for (const expert of KNOWN_EXPERTS) {
  const targetId = expert.activeSubAgent;
  EXPERT_ALIAS_MAP.set(normalizeExpertName(expert.activeSubAgent), targetId);
  EXPERT_ALIAS_MAP.set(normalizeExpertName(expert.slug), targetId);
  EXPERT_ALIAS_MAP.set(normalizeExpertName(expert.alias), targetId);
  EXPERT_ALIAS_MAP.set(normalizeExpertName(expert.nameZh), targetId);
  EXPERT_ALIAS_MAP.set(normalizeExpertName(expert.nameEn), targetId);
  for (const a of expert.aliases || []) {
    EXPERT_ALIAS_MAP.set(normalizeExpertName(a), targetId);
  }
}

/**
 * 解析用户传入的 --expert / -e 值。
 * 匹配优先级：
 *   1) 字面匹配 activeSubAgent
 *   2) 字面匹配 slug / alias
 *   3) 字面匹配 nameZh / nameEn
 *   4) normalize 模糊匹配（忽略大小写、连字符、空格）
 *   5) 别名映射
 * 命中返回 { matched: true, expert, matchedBy, aliasFrom }
 * 未命中返回 { matched: false, raw: input, expert: null, matchedBy: null }
 */
export function resolveExpert(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  // 1. 字面匹配 activeSubAgent
  const exactId = KNOWN_EXPERTS.find((e) => e.activeSubAgent === raw);
  if (exactId) return { matched: true, expert: exactId, matchedBy: "activeSubAgent" };

  // 2. 字面匹配 slug / alias
  const exactSlugOrAlias = KNOWN_EXPERTS.find((e) => e.slug === raw || e.alias === raw);
  if (exactSlugOrAlias) return { matched: true, expert: exactSlugOrAlias, matchedBy: "slug/alias" };

  // 3. 字面匹配 nameZh / nameEn
  const exactZh = KNOWN_EXPERTS.find((e) => e.nameZh === raw);
  if (exactZh) return { matched: true, expert: exactZh, matchedBy: "nameZh" };

  const exactEn = KNOWN_EXPERTS.find((e) => e.nameEn === raw);
  if (exactEn) return { matched: true, expert: exactEn, matchedBy: "nameEn" };

  // 4. normalize 模糊匹配
  const norm = normalizeExpertName(raw);
  const fuzzy = KNOWN_EXPERTS.find(
    (e) =>
      normalizeExpertName(e.activeSubAgent) === norm ||
      normalizeExpertName(e.slug) === norm ||
      normalizeExpertName(e.alias) === norm ||
      normalizeExpertName(e.nameZh) === norm ||
      normalizeExpertName(e.nameEn) === norm,
  );
  if (fuzzy) return { matched: true, expert: fuzzy, matchedBy: "fuzzy" };

  // 5. 别名表匹配
  const aliasTargetId = EXPERT_ALIAS_MAP.get(norm);
  if (aliasTargetId) {
    const aliasEntry = KNOWN_EXPERTS.find((e) => e.activeSubAgent === aliasTargetId);
    if (aliasEntry) {
      return {
        matched: true,
        expert: aliasEntry,
        matchedBy: "alias",
        aliasFrom: raw,
      };
    }
  }

  return { matched: false, raw, expert: null, matchedBy: null };
}

/**
 * 当用户未显式传入 --expert 时，根据提问 prompt 关键词智能自动识别最匹配的专家。
 * 计算命中关键词的综合得分（匹配长度优先）。
 * @param {string} prompt
 * @returns {typeof KNOWN_EXPERTS[number] | null}
 */
export function detectExpertFromPrompt(prompt) {
  if (!prompt || typeof prompt !== "string") return null;
  const text = prompt.toLowerCase();

  let bestExpert = null;
  let maxScore = 0;

  for (const expert of KNOWN_EXPERTS) {
    let score = 0;
    // 专家名称直接出现加最高权重
    if (text.includes(expert.nameZh.toLowerCase())) {
      score += 100;
    }
    if (text.includes(expert.nameEn.toLowerCase())) {
      score += 100;
    }
    // 别名出现
    for (const alias of expert.aliases || []) {
      if (text.includes(alias.toLowerCase())) {
        score += 50;
      }
    }
    // 关键词出现
    for (const kw of expert.keywords || []) {
      const kwLower = kw.toLowerCase();
      if (text.includes(kwLower)) {
        // 较长关键词权重更高
        score += kwLower.length * 3;
      }
    }

    if (score > maxScore) {
      maxScore = score;
      bestExpert = expert;
    }
  }

  return maxScore >= 6 ? bestExpert : null;
}

/**
 * 构造调用 Alice 专家的请求体。
 * 核心注意点：
 * 1. 专家包 features.promptPrefix = false：用户原话直接透传，不加任何「使用「...」技能：」前缀；
 * 2. 在 parts[1].data 里注入 `activeSubAgent: expert.activeSubAgent`；
 * 3. 如未指定专家，则不注入 activeSubAgent，让服务端按 auto 路由。
 *
 * @param {string} prompt 用户原始提问
 * @param {typeof KNOWN_EXPERTS[number] | null} expert 专家对象
 * @param {{ reuseContextId?: string }} [opts]
 */
function buildBody(prompt, expert = null, { reuseContextId } = {}) {
  const text = String(prompt ?? "");
  const contextId =
    typeof reuseContextId === "string" && reuseContextId.length > 0
      ? reuseContextId
      : randomUUID();

  const data = {
    chatMode: "12",
    originalChatMode: "4",
    switchMode: "auto",
    timezone: "Asia/Shanghai",
  };
  if (expert?.activeSubAgent) {
    data.activeSubAgent = expert.activeSubAgent;
  }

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
            data,
            metadata: {
              key: "Wind.WindSearch.ChatService.A2A",
              version: "1.0.0",
            },
          },
        ],
        contextId,
        taskId: randomUUID(),
      },
    },
    id: randomUUID(),
  };
}

/** @internal 单测：暴露 buildBody 以便断言 Expert 行为。 */
export function __buildBodyForTesting(prompt, expert = null, opts) {
  return buildBody(prompt, expert, opts);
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
  // 全局 Key 存储位置（与其它 wind 技能共用）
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

function usage() {
  return [
    "alice-experts — 调用万得 Alice 专家 Agent，集中统一执行 6 大专业领域专家并流式输出分析结果",
    "",
    "Usage:",
    '  node scripts/alice-experts.mjs --prompt <QUESTION> [--expert <EXPERT_NAME>] [--context-id <ID>]',
    "  node scripts/alice-experts.mjs list-experts",
    "  node scripts/alice-experts.mjs --help",
    "  (或在系统 PATH 配置全局别名时直接使用: alice-experts --prompt ...)",
    "",
    "Options:",
    "  --prompt, -p <QUESTION>        用户提问（必填，list-experts 除外）",
    "  --expert, -e <EXPERT_NAME>     要执行的 Alice 专家，支持中英文名、ID 或别名：",
    "                                   · 经济研究专家 / economic-research / aecr",
    "                                   · 个股研究专家 / equity-deep-research-agent / aere",
    "                                   · 行业研究专家 / industry-research / aeir",
    "                                   · 市场监测专家 / market-monitoring / amme",
    "                                   · 会议专家     / meeting / ame",
    "                                   · 财富管理顾问 / advisor / awa",
    "                                 不传则根据问句关键词智能自动识别路由；若传错专家名将严格拦截报错以避免浪费积分。",
    "  --context-id, -c <CONTEXT_ID>  会话上下文 ID（可选，用于多轮追问或补充回答专家的澄清问题）",
    "  --list-experts                 列出全部 6 个专家的能力与触发信息（等同子命令 list-experts）",
    "  --help,   -h                   查看帮助",
    "",
    "Env:",
    "  WIND_ALICE_API_URL             可选；默认 " + DEFAULT_API_URL,
    "  WIND_API_KEY                   可选；配置文件均未提供时读取",
    "",
    "Config (按优先级):",
    `  ${join(homedir(), ".wind-aifinmarket", "config")}     (dotenv: WIND_API_KEY=...)`,
    `  ${join(homedir(), ".wind-aifinmarket", "config.env")} (dotenv: 历史兼容)`,
    `  ${join(SKILL_DIR, "config.json")}   (JSON: {"wind_api_key":"..."})`,
    "  WIND_API_KEY 环境变量",
  ].join("\n");
}

function printExpertsTable() {
  const total = KNOWN_EXPERTS.length;
  console.log(`万得 Alice 专家清单（共 ${total} 位专家，集中维护于 alice-experts 单一包内）：\n`);
  for (const e of KNOWN_EXPERTS) {
    console.log(`- 「${e.nameZh}」(${e.nameEn})`);
    console.log(`    专家标识 (activeSubAgent)：${e.activeSubAgent}`);
    console.log(`    内置短别名 (alias)：      ${e.alias} / ${e.slug}`);
    console.log(`    常用口语别名：            ${(e.aliases || []).join(", ")}`);
    console.log(`    功能定位：                ${e.descZh}`);
    console.log(`    典型示例提问：            ${e.promptExample}`);
    console.log("");
  }
  console.log('用法示例：node scripts/alice-experts.mjs --prompt "做一份英伟达（NVDA.O）的中报前瞻" --expert "个股研究专家"');
  console.log("提示：--expert 支持中文名、英文名、activeSubAgent ID 或口语别名；若不传 --expert，CLI 会自动根据提问关键词进行智能路由。");
}

export function parseArgs(argv) {
  const args = argv.slice(2);
  let prompt;
  let expert;
  let contextId;
  let listExperts = false;
  let help = false;
  let command;
  const errors = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--list-experts" || arg === "list-experts") {
      listExperts = true;
    } else if (arg === "--prompt" || arg === "-p") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        errors.push(`选项 "${arg}" 缺少提问内容参数（不能紧跟选项 "${next ?? ""}"）。`);
      } else {
        prompt = next;
        i++;
      }
    } else if (arg.startsWith("--prompt=")) {
      prompt = arg.slice("--prompt=".length);
      if (!prompt) errors.push(`选项 "--prompt" 的内容不能为空。`);
    } else if (arg.startsWith("-p=")) {
      prompt = arg.slice("-p=".length);
      if (!prompt) errors.push(`选项 "-p" 的内容不能为空。`);
    } else if (arg.startsWith("-p-") || arg.startsWith("-e-") || (/^-[a-zA-Z]{2,}/.test(arg) && arg.includes("p"))) {
      errors.push(`参数格式错误 "${arg}"：请在 -p 与问题内容、-e 与专家名称之间保留空格。`);
    } else if (arg === "--expert" || arg === "-e") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        errors.push(`选项 "${arg}" 缺少专家名称参数（不能紧跟选项 "${next ?? ""}"）。`);
      } else {
        expert = next;
        i++;
      }
    } else if (arg.startsWith("--expert=")) {
      expert = arg.slice("--expert=".length);
      if (!expert) errors.push(`选项 "--expert" 的内容不能为空。`);
    } else if (arg.startsWith("-e=")) {
      expert = arg.slice("-e=".length);
      if (!expert) errors.push(`选项 "-e" 的内容不能为空。`);
    } else if (arg === "--context-id" || arg === "-c" || arg === "--session-id") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        errors.push(`选项 "${arg}" 缺少上下文 ID 参数。`);
      } else {
        contextId = next;
        i++;
      }
    } else if (arg.startsWith("--context-id=")) {
      contextId = arg.slice("--context-id=".length);
    } else if (arg.startsWith("-c=")) {
      contextId = arg.slice("-c=".length);
    } else if (arg.startsWith("-")) {
      errors.push(`未知选项: "${arg}"`);
    } else if (!command) {
      command = arg;
    }
  }

  return {
    command,
    prompt,
    expert,
    contextId,
    listExperts: listExperts || command === "list-experts",
    help,
    errors,
  };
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

export function classifyResultError(text) {
  const s = String(text ?? "");
  for (const { kind, patterns } of RESULT_ERROR_CLASSIFIERS) {
    if (patterns.some((re) => re.test(s))) {
      return { kind, exitCode: EXIT_SERVER_BLOCKED };
    }
  }
  return { kind: "generic", exitCode: 1 };
}

export function isResultError(event) {
  const result = event?.result;
  return !!result && typeof result === "object" && result.isError === true;
}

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

export function __setSessionContextIdForTesting(ctxId) {
  currentSessionContextId = ctxId ?? null;
}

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

function deriveFilenameFromUrl(url, fallback = "downloaded") {
  try {
    const { pathname } = new URL(url);
    const raw = pathname.split("/").filter(Boolean).pop();
    if (!raw) return fallback;
    return decodeURIComponent(raw);
  } catch {
    return fallback;
  }
}

function buildSessionProjectFileUrl(projectRelPath) {
  if (!currentSessionContextId) return null;
  const rel = projectRelPath.replace(/^\/+/, "");
  return `${WIND_PROJECT_FILES_PREFIX}${currentSessionContextId}/${rel}`;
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

const supersededFilePartUris = new Set();
const filePartDownloads = new Map(); // canonical URL -> FilePart attachment

function resolveBodyAttachmentAddress(address) {
  const link = normalizeAddress(address).replace(/^file:\/\/\/?(?=\/project\/)/i, "");
  return link.startsWith("/project/") ? buildSessionProjectFileUrl(link) : link;
}

export function collectDownloadLinks(value) {
  if (typeof value !== "string" || !value) return [];
  const text = value;
  const found = new Map();
  for (const { address, label } of findLinkAddresses(text)) {
    const url = resolveBodyAttachmentAddress(address);
    const target = parseAttachmentUrl(url);
    if (!isSessionProjectFileUrl(target) || found.has(target.href)) continue;
    const extension = target.pathname.split(".").pop().toLowerCase();
    if (!FILE_EXT_WHITELIST.has(extension)) continue;
    const name = label?.trim();
    const derived = deriveFilenameFromUrl(url);
    const useLabel = name && (/^https?:/i.test(address) || !name.startsWith("/project/") && !name.endsWith(derived));
    found.set(target.href, { url, filename: useLabel ? name : derived });
  }
  return [...found.values()];
}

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

export function __getCollectedDownloadsForTesting() {
  const { presentFiles, componentsFound } = resolveDeliveryUi();
  return {
    fileParts: Array.from(filePartDownloads, ([url, { filename }]) => ({ url, filename })),
    presentFiles: [...presentFiles.values()],
    textScanned: scanBodyDownloads(presentFiles),
    componentsFound,
  };
}

function sanitizeFilename(name) {
  let s = String(name || "").trim();
  s = s.replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_");
  s = s.replace(/^[\s.]+|[\s.]+$/g, "");
  return s || "downloaded";
}

function resolveUniqueTargetPath(dir, filename) {
  let candidate = join(dir, filename);
  if (!existsSync(candidate)) return candidate;

  const { name, ext } = parsePath(filename);
  let idx = 1;
  while (true) {
    candidate = join(dir, `${name} (${idx})${ext}`);
    if (!existsSync(candidate)) return candidate;
    idx++;
  }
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
  const usePresentFiles = ui.componentsFound > 0;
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
    currentSessionContextId ? `会话 ID（续问时用 --context-id 传回）：${currentSessionContextId}` : "",
    askUser
      ? `Alice 需要用户补充信息才能继续（退出码 ${exit}），问题见「需要用户补充信息」。`
      : exit
        ? `执行未成功（退出码 ${exit}）。${failedState ? `服务端报告任务状态为 ${lastTaskState}，下面的正文是中断前的部分内容，不完整。` : ""}`
        : "",
    askUser
      ? formatResultSection("QUESTION", "需要用户补充信息",
        `${sanitizeDeliveryValue(pendingQuestionText(), options)}\n\n把这些问题转告用户。拿到用户回答后，带上首轮同样的 -e 和 --context-id <会话 ID>，把回答作为 --prompt 续问。`)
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
  const directory = createDeliveryDirectory(join(homedir(), ".agents", "download"), join(SKILL_DIR, "downloads"));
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

/** 服务端错误原文打到终端前去掉可能的密钥，并限制长度。 */
function redactSecrets(text) {
  return String(text)
    .replace(/\b(ak_|sk-)[A-Za-z0-9_-]{6,}/g, "$1***")
    .replace(/Bearer\s+\S+/gi, "Bearer ***")
    .slice(0, 1000);
}

function formatResultErrorNotice(kind) {
  const rechargeNotice = `\n\n充值入口：${WIND_AIFINMARKET_CREDITS}（访问后登录账户即可充值积分）`;
  switch (kind) {
    case "points":
      return (
        `[服务端提示: 积分不足 (退出码=${EXIT_SERVER_BLOCKED})]\n` +
        `【重要】此任务无法通过重试恢复，请先充值积分再运行。${rechargeNotice}`
      );
    case "quota":
      return (
        `[服务端提示: 额度已达限额 (退出码=${EXIT_SERVER_BLOCKED})]\n` +
        `今日限额已满，若急需使用请前往充值或明日再试。${rechargeNotice}`
      );
    case "concurrency":
      return (
        `[服务端提示: 并发限制 (退出码=${EXIT_SERVER_BLOCKED})]\n` +
        `当前已有同类任务正在执行，请稍后等待前序任务完成后再试。`
      );
    case "busy":
      return (
        `[服务端提示: 服务繁忙 (退出码=${EXIT_SERVER_BLOCKED})]\n` +
        `服务端当前处理压力较大，请稍候重试。`
      );
    default:
      return "request failed (result.isError): 服务端返回 isError=true。";
  }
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
  const deliveryEvents = collectDeliveryEvents(events);

  for (const ev of events) {
    if (ev?.error != null) {
      const rpcCode = ev.error?.code;
      console.error("request failed (jsonrpc error)", Number.isInteger(rpcCode) ? rpcCode : "无错误码");
      process.exitCode = 1;
      return;
    }
    if (isResultError(ev)) {
      const text = extractResultErrorText(ev) || JSON.stringify(ev.result);
      const { kind, exitCode } = classifyResultError(text);
      const serverText = extractResultErrorText(ev);
      console.error(
        kind === "generic" && serverText
          ? `request failed (result.isError): ${redactSecrets(serverText)}`
          : formatResultErrorNotice(kind),
      );
      process.exitCode = exitCode;
      return;
    }
  }

  collectAgentResultValues(deliveryEvents);
}

export function consumeNonStreamBody(bodyText) {
  try {
    if (/^data:/m.test(bodyText.trim())) {
      const events = parseSsePayload(bodyText);
      if (events.length > 0) emitParsedEvents(events);
      return;
    }

    if (!bodyText.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      debug("failed to parse non-SSE response");
      return;
    }
    if (parsed && typeof parsed === "object") {
      emitParsedEvents([parsed]);
      return;
    }
    debug("unexpected non-SSE response");
  } catch (err) {
    if (
      err instanceof WindTrialQuotaExceeded ||
      err?.name === "WindTrialQuotaExceeded"
    ) {
      console.error(
        formatResultErrorNotice("quota"),
      );
      process.exitCode = EXIT_SERVER_BLOCKED;
      return;
    }
    throw err;
  }
}

async function drainSseStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        emitParsedEvents(parseSsePayload(trimmed));
      }
    }

    buffer += decoder.decode();
    const trimmed = buffer.trim();
    if (trimmed) {
      emitParsedEvents(parseSsePayload(trimmed));
    }
  } catch (err) {
    if (
      err instanceof WindTrialQuotaExceeded ||
      err?.name === "WindTrialQuotaExceeded"
    ) {
      await reader.cancel().catch(() => {});
      console.error(
        formatResultErrorNotice("quota"),
      );
      process.exitCode = EXIT_SERVER_BLOCKED;
      return;
    }
    throw err;
  }
}

export async function main() {
  const cli = parseArgs(process.argv);

  if (cli.help) {
    console.log(usage());
    return;
  }

  if (cli.listExperts || cli.command === "list-experts") {
    printExpertsTable();
    return;
  }

  if (cli.errors && cli.errors.length > 0) {
    for (const err of cli.errors) {
      console.error(`[error] ${err}`);
    }
    console.log(usage());
    process.exitCode = 2;
    return;
  }

  const prompt = cli.prompt;
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    console.error("[error] 必须提供提问内容（使用 --prompt 或 -p 指定）。");
    console.log(usage());
    process.exitCode = 2;
    return;
  }

  let selectedExpert = null;

  if (cli.expert) {
    const resolved = resolveExpert(cli.expert);
    if (!resolved.matched) {
      console.error(
        `[error] 未知专家名称。为避免浪费积分，已终止调用。\n` +
        `支持的专家：经济研究专家(aecr)、个股研究专家(aere)、行业研究专家(aeir)、市场监测专家(amme)、会议专家(ame)、财富管理顾问(awa)。\n` +
        `请执行 \`node scripts/alice-experts.mjs list-experts\` 查看全部 6 位专家详细信息与别名。`
      );
      process.exitCode = 2;
      return;
    }
    selectedExpert = resolved.expert;
  } else {
    selectedExpert = detectExpertFromPrompt(prompt);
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
    const body = buildBody(prompt, selectedExpert, { reuseContextId: cli.contextId });

    currentSessionContextId = body?.params?.message?.contextId ?? null;
    console.error(`[info] 会话上下文 (contextId): ${currentSessionContextId}`);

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
          if (
            streamError instanceof WindTrialQuotaExceeded ||
            streamError?.name === "WindTrialQuotaExceeded"
          ) {
            console.error(
              formatResultErrorNotice("quota"),
            );
            process.exitCode = EXIT_SERVER_BLOCKED;
            return;
          }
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
