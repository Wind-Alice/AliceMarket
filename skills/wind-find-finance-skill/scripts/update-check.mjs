#!/usr/bin/env node
// 万得 Skill 的自动更新（wind-find-finance-skill、wind-alice、alice-experts 共用同一份）。
//
// 三种运行方式：
//   node scripts/update-check.mjs            直接运行（find-finance 的 SKILL.md 第 1 步）：触发一次后台更新后立即退出，不输出内容。
//   import { spawnUpdateCheck }              其他脚本在调用结束后触发（wind-alice、alice-experts），作用同上。
//   node <副本> <Skill 目录>                  后台更新（更新会替换 Skill 目录，所以运行的是复制到缓存目录的副本）。
// 触发条件：当天（UTC 日期）还没成功更新过、且上次失败已过去 6 小时。
//
// 后台更新流程（整台机器一把锁，已有更新在跑就直接退出）：
//   1. 等 Skill 空闲 10 秒，最多等 5 分钟。
//   2. npx skills update：按安装记录更新。
//   3. 第 2 步没能更新本 Skill（报失败、找不到本 Skill、无法检查来源）时，从来源下载到临时目录，
//      包完整且版本不低于当前就覆盖本目录。来源依次为安装记录里的地址、官方 GitHub、官方 Gitee。
//   4. 第 2 步成功、但本目录不是 <根>/.agents/skills 里 npx skills 管理的那份时，用那份覆盖本目录。
// 结果写进 scripts/update-state.json，只记实际发生的事；失败不影响发现流程。
// 设置环境变量 WIND_SKILL_AUTO_UPDATE=0 关闭（在代码仓库里直接运行时要设，否则会对仓库目录执行 npx skills）。

import {
  closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ------------------------------ 常量 ------------------------------

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
// 被 import 时 process.argv 属于调用方，不能拿来判断。
const DIRECT = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
})();
const WORKER = DIRECT && Boolean(process.argv[2]);
const SKILL_DIR = WORKER ? resolve(process.argv[2]) : dirname(SCRIPT_DIR);
const SKILL_NAME = basename(SKILL_DIR);
const STATE_FILE = join(SKILL_DIR, 'scripts', 'update-state.json');
const CACHE_DIR = join(homedir(), '.cache', 'wind-aifinmarket');
const LOCK_FILE = join(CACHE_DIR, 'update.lock');

const OFFICIAL_SOURCES = ['Wind-Alice/AliceMarket', 'https://gitee.com/WindAlice/AliceMarket.git'];

const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000; // 更新失败后隔这么久再试
const QUIET_MS = 10 * 1000; // Skill 这么久没被使用才开始更新
const MAX_WAIT_MS = 5 * 60 * 1000; // 一直在用就最多等这么久，之后记 deferred
const COMMAND_TIMEOUT_MS = 3 * 60 * 1000; // 每条 npx 命令
const LOCK_STALE_MS = 30 * 60 * 1000; // 大于一次更新的最长时间（5 + 3 + 3×3 分钟），超过视为上次异常退出留下的锁

// 一个包至少要有的文件；缺了说明下载不完整。
const REQUIRED_FILES = ['SKILL.md', 'scripts/update-check.mjs'];
// 不属于 Skill 包本身的文件：覆盖时保留，比较内容时不算。
const LOCAL_FILES = new Set(['config.json', 'scripts/update-state.json']);

// npx skills 退出码为 0 也可能没有更新本 Skill，按输出判断。
const NOT_UPDATED_OUTPUT = new RegExp([
  'failed to (update|add|install)',
  'No installed skills found matching',
  'cannot be checked automatically',
  'cannot be updated automatically',
  'Failed to check skills from',
].join('|'), 'i');

// ------------------------------ 状态 ------------------------------

const today = () => new Date().toISOString().slice(0, 10);

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function updatedToday(state) {
  return Boolean(state && state.status === 'success' && state.date === today());
}

// finishedAt 缺失或无法解析时按「不在冷却期」处理，不会因为状态文件异常而永远不更新。
function failedRecently(state) {
  if (!state || state.status !== 'failed') return false;
  const finishedAt = Date.parse(state.finishedAt);
  return Number.isFinite(finishedAt) && Date.now() - finishedAt < RETRY_AFTER_FAILURE_MS;
}

// ------------------------------ 触发 ------------------------------

// 记下使用时间，把本脚本复制到缓存目录后以分离进程运行。任何失败都忽略；Skill 目录不可写时写不进使用时间，也就不启动。
export function spawnUpdateCheck() {
  try {
    if (process.env.WIND_SKILL_AUTO_UPDATE === '0') return;
    const previous = readState();
    if (updatedToday(previous) || failedRecently(previous)) return;
    const state = { ...(previous || {}), lastUsedAt: new Date().toISOString(), lastUsedPid: process.pid };
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
    mkdirSync(CACHE_DIR, { recursive: true });
    const runner = join(CACHE_DIR, `update-check-${SKILL_NAME}-${process.pid}.mjs`);
    copyFileSync(SCRIPT_PATH, runner);
    // 用当前进程的 node：agent 可能用绝对路径启动 node（nvm、桌面应用），PATH 里不一定有 node。
    const child = spawn(process.execPath, [runner, SKILL_DIR], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 更新是尽力而为，任何失败都不影响发现流程。
  }
}

// ------------------------------ 安装范围与安装记录 ------------------------------

// Skill 目录形如 <根>/.<agent>/skills/<name>。<根> 是用户主目录为全局安装，否则为项目安装，<根> 即项目根目录。
const ROOT = resolve(SKILL_DIR, '..', '..', '..');
const samePath = (a, b) => {
  const norm = (p) => resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};
const IS_GLOBAL = samePath(ROOT, homedir());

// 只读本安装对应的那份安装记录：全局读全局的，项目读项目根目录的。
function readLockEntry() {
  const files = IS_GLOBAL
    ? [process.env.XDG_STATE_HOME && join(process.env.XDG_STATE_HOME, 'skills', '.skill-lock.json'),
      join(homedir(), '.agents', '.skill-lock.json')]
    : [join(ROOT, 'skills-lock.json')];
  for (const file of files.filter(Boolean)) {
    try {
      const entry = JSON.parse(readFileSync(file, 'utf8'))?.skills?.[SKILL_NAME];
      if (entry) return { file, entry };
    } catch {
      // 文件不存在或不是合法 JSON：看下一个。
    }
  }
  return { file: null, entry: null };
}

// 安装记录里的来源地址。本地文件夹来源在项目安装记录里是相对路径，按安装记录所在目录解析。
function sourceFromLock({ file, entry }) {
  if (!entry) return null;
  if (entry.sourceUrl) return entry.sourceUrl;
  const source = entry.source || '';
  if (entry.sourceType === 'github' && /^[\w.-]+\/[\w.-]+$/.test(source)) return `https://github.com/${source}.git`;
  if ((entry.sourceType === 'gitee' || entry.sourceType === 'git') && /^[\w.-]+\/[\w.-]+$/.test(source)) {
    return `https://gitee.com/${source}.git`;
  }
  if (entry.sourceType === 'local' && source && !isAbsolute(source)) return resolve(dirname(file), source);
  return source || null;
}

// 来源会拼进命令行：含 shell 特殊字符或以 - 开头的一律不用。
const safeSource = (s) => typeof s === 'string' && s.length > 0 && !s.startsWith('-') && !/[&|<>^"%!`$;\r\n]/.test(s);

function downloadSources(lock) {
  const seen = new Set();
  return [sourceFromLock(lock), ...OFFICIAL_SOURCES].filter((s) => {
    if (!safeSource(s) || seen.has(s.toLowerCase())) return false;
    seen.add(s.toLowerCase());
    return true;
  });
}

// ------------------------------ 执行 npx skills ------------------------------

// Windows 上 npx 是 npx.cmd，要经 cmd.exe 执行：自己拼好整行并加引号，不让 Node 再转义一次。
function runNpx(args, cwd) {
  const win = process.platform === 'win32';
  const quote = (a) => (/[\s"]/.test(a) ? `"${a}"` : a);
  const [bin, argv, extra] = win
    ? ['cmd.exe', ['/d', '/s', '/c', `"npx ${args.map(quote).join(' ')}"`], { windowsVerbatimArguments: true }]
    : ['npx', args, {}];
  const r = spawnSync(bin, argv, {
    cwd, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: COMMAND_TIMEOUT_MS, windowsHide: true, ...extra,
  });
  const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
  const ok = r.status === 0 && !NOT_UPDATED_OUTPUT.test(output);
  const error = ok ? null
    : r.error ? String(r.error.message || r.error)
      : r.status !== 0 ? `npx skills 退出码 ${r.status}` : 'npx skills 没有更新本 Skill';
  return { command: `npx ${args.join(' ')}`, ok, error, output };
}

// ------------------------------ Skill 目录 ------------------------------

// 版本号：wind-mcp-skill 写在 scripts/mcp.mjs（或 cli.mjs）的 SKILL_VERSION 常量里，其他 Skill 写在 package.json 的 version。
function readVersion(dir) {
  for (const file of ['scripts/mcp.mjs', 'scripts/cli.mjs']) {
    try {
      const m = readFileSync(join(dir, file), 'utf8').match(/SKILL_VERSION = '(\d+(?:\.\d+)*)'/);
      if (m) return m[1];
    } catch {
      // 看下一个文件。
    }
  }
  try {
    const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    if (/^\d+(\.\d+)*$/.test(version)) return version;
  } catch {
    // 没有 package.json。
  }
  return null;
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// 目录内容的哈希，不含 LOCAL_FILES。读不了时返回 null。
function hashDir(dir) {
  try {
    const hash = createHash('sha256');
    const files = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        const rel = full.slice(dir.length + 1).replace(/\\/g, '/');
        if (LOCAL_FILES.has(rel)) continue;
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) files.push([rel, full]);
      }
    };
    walk(dir);
    files.sort(([a], [b]) => a.localeCompare(b));
    for (const [rel, full] of files) hash.update(rel).update('\0').update(readFileSync(full)).update('\0');
    return hash.digest('hex');
  } catch {
    return null;
  }
}

// 用 pkgDir 里的包覆盖本 Skill 目录，前提是包完整且版本不低于当前。
// 返回 { replaced, error }：包有问题时 error 非空；版本更低或内容相同时不覆盖，replaced=false。
// 覆盖方式和 npx skills 一样：删掉新包里没有的文件，再复制新文件；保留 LOCAL_FILES。目录是软链时写它指向的真实目录。
function replaceSkillDir(pkgDir) {
  const version = readVersion(pkgDir);
  if (REQUIRED_FILES.some((f) => !existsSync(join(pkgDir, f))) || !version) {
    return { replaced: false, error: `包不完整：${pkgDir}` };
  }
  const current = readVersion(SKILL_DIR);
  if (current && compareVersions(version, current) < 0) return { replaced: false, error: null };
  if (hashDir(pkgDir) === hashDir(SKILL_DIR)) return { replaced: false, error: null };

  const target = realpathSync(SKILL_DIR);
  const prune = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const rel = full.slice(target.length + 1).replace(/\\/g, '/');
      if (LOCAL_FILES.has(rel)) continue;
      if (!existsSync(join(pkgDir, rel))) rmSync(full, { recursive: true, force: true });
      else if (e.isDirectory()) prune(full);
    }
  };
  const isPackageFile = (src) => !LOCAL_FILES.has(src.slice(pkgDir.length + 1).replace(/\\/g, '/'));
  try {
    prune(target);
    cpSync(pkgDir, target, { recursive: true, force: true, filter: isPackageFile });
    return { replaced: true, error: null };
  } catch (err) {
    return { replaced: false, error: `覆盖 Skill 目录失败：${err.message}` };
  }
}

// 从一个来源下载到临时目录（只装给 universal 即 .agents/skills，复制而非软链），再覆盖本目录。
function updateFromSource(source) {
  const tmp = mkdtempSync(join(tmpdir(), 'wind-skill-update-'));
  try {
    const run = runNpx(['skills', 'add', source, '--skill', SKILL_NAME, '-y', '--copy', '-a', 'universal'], tmp);
    if (!run.ok) return { ...run, source };
    const { error } = replaceSkillDir(join(tmp, '.agents', 'skills', SKILL_NAME));
    return { ...run, source, ok: !error, error };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ------------------------------ 更新 ------------------------------

function runUpdate(lock) {
  const before = hashDir(SKILL_DIR);
  const outputs = [];
  // npx skills 重装时会删掉整个 Skill 目录，config.json 也会被删，更新完写回。
  const configFile = join(SKILL_DIR, 'config.json');
  const savedConfig = existsSync(configFile) ? readFileSync(configFile) : null;

  const args = ['skills', 'update', SKILL_NAME, '-y', IS_GLOBAL ? '-g' : '-p'];
  let result = { ...runNpx(args, IS_GLOBAL ? homedir() : ROOT), method: 'update', source: null };
  outputs.push(result.output);

  if (result.ok) {
    // npx skills 按当前运行的 agent 决定写到哪里，可能只更新了 <根>/.agents/skills 那份。
    // 那份不是本目录时，用它覆盖本目录（版本不低于本目录才覆盖）。
    const managed = join(ROOT, '.agents', 'skills', SKILL_NAME);
    if (existsSync(managed) && !samePath(realpathSync(managed), realpathSync(SKILL_DIR))) {
      const { error } = replaceSkillDir(managed);
      result = { ...result, method: 'copy-managed', source: managed, ok: !error, error };
    }
  } else {
    for (const source of downloadSources(lock)) {
      result = { ...updateFromSource(source), method: 'download' };
      outputs.push(`--- ${result.command} ---\n${result.output}`);
      if (result.ok) break;
    }
  }

  if (savedConfig && !existsSync(configFile)) writeFileSync(configFile, savedConfig, { mode: 0o600 });
  const after = hashDir(SKILL_DIR);
  return {
    status: result.ok ? 'success' : 'failed',
    method: result.method,
    source: result.source,
    command: result.command,
    error: result.error,
    changed: before && after ? before !== after : null,
    output: outputs.filter(Boolean).join('\n\n').slice(-2000),
  };
}

// ------------------------------ 锁与后台入口 ------------------------------

function writeState(lock, fields) {
  const state = {
    date: today(),
    scope: IS_GLOBAL ? 'global' : 'project',
    lockFile: lock.file,
    lockFound: Boolean(lock.entry),
    ...fields,
    finishedAt: new Date().toISOString(),
  };
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

// 锁只用「文件存在」表示，创建后立即关闭。已有未过期的锁就不更新。
function acquireLock() {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    try {
      if (Date.now() - statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) unlinkSync(LOCK_FILE);
    } catch {
      // 没有锁。
    }
    closeSync(openSync(LOCK_FILE, 'wx'));
    return true;
  } catch {
    return false;
  }
}

function releaseLock() {
  try {
    unlinkSync(LOCK_FILE);
  } catch {
    // 已不存在。
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// 每次触发都会写 lastUsedAt；等它停下 QUIET_MS 再更新，免得替换目录时 Skill 正在被读。
async function waitUntilQuiet() {
  const started = Date.now();
  for (;;) {
    const last = Date.parse(readState()?.lastUsedAt) || 0;
    if (Date.now() - last >= QUIET_MS) return true;
    if (Date.now() - started >= MAX_WAIT_MS) return false;
    await sleep(QUIET_MS);
  }
}

async function work() {
  if (!acquireLock()) return;
  const lock = readLockEntry();
  try {
    if (updatedToday(readState())) return;
    if (!(await waitUntilQuiet())) {
      writeState(lock, { status: 'deferred', error: 'Skill 一直在被使用，本次不更新' });
      return;
    }
    writeState(lock, { status: 'updating' });
    writeState(lock, runUpdate(lock));
  } catch (err) {
    writeState(lock, { status: 'failed', error: String(err?.message || err) });
  } finally {
    releaseLock();
  }
}

// 运行结束删掉缓存目录里的副本（只删副本，不删 Skill 目录里的原件）。
function removeRunnerCopy() {
  if (!samePath(SCRIPT_DIR, CACHE_DIR)) return;
  try {
    unlinkSync(SCRIPT_PATH);
  } catch {
    // 已不存在。
  }
}

// 连状态都写不进去（如 Skill 目录不可写）时没有别的办法记录，静默结束。
if (WORKER) work().catch(() => {}).finally(removeRunnerCopy);
else if (DIRECT) spawnUpdateCheck();
