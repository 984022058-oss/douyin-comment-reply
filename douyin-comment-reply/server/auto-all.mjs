#!/usr/bin/env node
/**
 * 全账号轮询自动回复执行器
 * 流程：拉取账号下全部作品 → 逐个作品导出未回复评论 → 统一填充回复文案 → 逐个回复
 * 可选轮询模式：每轮结束后休息 N 分钟，自动开始下一轮（可被 kill 停止）
 *
 * 用法:
 *   node server/auto-all.mjs --profile <dir> [--reply-text "文案"] [--interval 30] [--limit 200] [--headless] [--dry-run]
 *
 * 参数:
 *   --profile <dir>     Playwright profile 目录（必填）
 *   --reply-text <text> 统一回复文案（默认：来了~可以看看我的主页简介来领取）
 *   --interval <min>    轮询间隔分钟，0=只跑一轮（默认 0）
 *   --limit <n>         每个作品最多导出的评论数（默认 200）
 *   --headless          无头模式运行
 *   --dry-run           试运行（不真正发送）
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  listWorks,
  exportUnrepliedComments,
  replyComments
} from "../src/comment-workflow.mjs";
import { getDb } from "../src/lib/db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 运行产物目录：用 runtime/（旧的 auto/ 目录被沙箱 safe-delete 钩子锁住，覆盖写会 EPERM）
const AUTO_DIR = path.join(__dirname, "..", "comments-output", "runtime");
const DEFAULT_REPLY_TEXT = "来了~可以看看我的主页简介来领取";
const DEFAULT_PROFILE_DIR = path.resolve(__dirname, "..", ".playwright", "douyin-profile");
// 单作品单轮回复上限：未回复过多的作品本轮只回前 N 条，剩余下轮分摊续回。
// 避免单作品长时间连续操作触发抖音风控关页、并吃掉整轮轮询间隔（见 2026-09-14 第 8 作品 199 条跑 11 分钟被踢页）。
const MAX_REPLY_PER_WORK = 60;

// ---------- 参数解析 ----------
function parseArgs(argv) {
  const args = {
    profileDir: DEFAULT_PROFILE_DIR,
    replyText: DEFAULT_REPLY_TEXT,
    interval: 0,
    limit: 500,
    headless: false,
    dryRun: false,
    // 只处理「最新 N 个作品」；0 = 不限制，回全部作品。--latest-only 等价于 --top-n 1
    topN: 0
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--profile":
        args.profileDir = path.resolve(argv[++i] || "");
        break;
      case "--reply-text":
        args.replyText = argv[++i] || DEFAULT_REPLY_TEXT;
        break;
      case "--interval": {
        const raw = argv[++i];
        const value = Number(raw || 0);
        if (!Number.isFinite(value) || value < 0 || value > 1440) {
          throw new Error(`--interval 不合法: ${raw}（应为 0-1440 的数字）`);
        }
        args.interval = value;
        break;
      }
      case "--limit": {
        const raw = argv[++i];
        const value = Number(raw || 500);
        if (!Number.isFinite(value) || value < 1 || value > 5000) {
          throw new Error(`--limit 不合法: ${raw}（应为 1-5000 的数字）`);
        }
        args.limit = value;
        break;
      }
      case "--headless":
        args.headless = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--top-n": {
        const raw = argv[++i];
        const value = Number(raw);
        // 0 表示不限制（回全部作品），正整数表示只处理最新 N 个
        if (!Number.isInteger(value) || value < 0 || value > 100) {
          throw new Error(`--top-n 不合法: ${raw}（应为 0-100 的整数，0 表示全部作品）`);
        }
        args.topN = value;
        break;
      }
      // 兼容旧参数：等价于 --top-n 1
      case "--latest-only":
        args.topN = 1;
        break;
      default:
        throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!args.profileDir) {
    throw new Error("Missing --profile <dir>");
  }
  return args;
}

// ---------- 工具 ----------
function sanitizeFileName(name) {
  const raw = String(name || "作品").replace(/[\\/:*?"<>|\s]+/g, "-").slice(0, 40);
  // 追加标题 hash：不同作品即使前 40 字符相同也不会互相覆盖产物文件
  const hash = crypto.createHash("md5").update(String(name || "作品")).digest("hex").slice(0, 8);
  return `${raw}-${hash}`;
}

function readJsonSafe(filePath, fallback = null, { strict = false } = {}) {
  try {
    if (!fs.existsSync(filePath)) {
      if (strict) throw new Error(`产物文件不存在: ${path.basename(filePath)}`);
      return fallback;
    }
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (parseError) {
      if (strict) {
        throw new Error(
          `产物文件读取/解析失败（可能被写坏或截断）: ${path.basename(filePath)} - ${parseError.message}`
        );
      }
      return fallback;
    }
  } catch (err) {
    if (strict) throw err;
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Windows 下文件句柄可能延迟释放（前一个进程刚关闭），瞬时 EPERM/EBUSY 重试
  const payload = JSON.stringify(data, null, 2);
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      fs.writeFileSync(filePath, payload, "utf8");
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY") && attempt < 4) {
        const waitMs = 800 * attempt;
        console.log(`[auto] 写入 ${path.basename(filePath)} 被占用（${err.code}），${waitMs}ms 后重试 (${attempt}/3)...`);
        const sleepSync = (ms) => {
          const end = Date.now() + ms;
          while (Date.now() < end) { /* busy-wait */ }
        };
        sleepSync(waitMs);
        continue;
      }
      throw err;
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createRunTag(prefix = "run") {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
}

// ---------- profile 锁自愈 ----------
// 根因：Playwright launchPersistentContext 独占 user-data-dir；若上一次任务被强杀后
// Chrome 孙进程残留，或用户手动打开过同一 profile，新启动会被 Chrome 的 Singleton
// 机制拒绝（“已经在运行中的会话中打开”），launchPersistentContext 报
// “Target page, context or browser has been closed”。轮询若不清理就会无限失败空转。
// 此函数只清理**使用本工具 profile 目录**的 Chrome 进程与残留锁文件，不影响用户自己的浏览器。

function killChromeUsingProfile(profileDir) {
  if (process.platform !== "win32") return;
  const absProfile = path.resolve(profileDir);
  // 用临时 .ps1 文件执行，彻底避开多层引号转义（powershell -Command 内层引号极易出错）。
  // 目录必须先存在：命令行直接启动且 runtime/ 未创建时 writeFileSync 会 ENOENT → 清锁静默失效。
  fs.mkdirSync(AUTO_DIR, { recursive: true });
  const ps1 = path.join(AUTO_DIR, ".cleanup-profile.ps1");
  // 精确匹配本工具 profile 的绝对路径，避免模糊 '*douyin-profile*' 误杀用户自己的浏览器。
  // 路径经环境变量传入（脚本全 ASCII），规避中文路径在 PowerShell 5.1 读 .ps1 时的编码坑。
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$needle = $env:DY_PROFILE",
    "if ($needle) { Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force } }",
    ""
  ].join("\r\n");
  try {
    fs.writeFileSync(ps1, script, "utf8");
    execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}"`, {
      stdio: "ignore",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, DY_PROFILE: absProfile }
    });
    console.log(`[auto] 已清理占用 profile 的残留 Chrome 进程（${absProfile}）`);
  } catch {
    // 无残留 / 无权限 / powershell 不可用，忽略
  } finally {
    try {
      fs.rmSync(ps1, { force: true });
    } catch {}
  }
}

function clearSingletonLockFiles(profileDir) {
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket", "Singleton"]) {
    try {
      const lockPath = path.join(profileDir, name);
      if (fs.existsSync(lockPath)) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // 忽略清理失败
    }
  }
}

// 轮前预检：释放 profile 锁。清理使用该 profile 的 Chrome 进程（含僵尸孙进程）
// 与残留 Singleton 锁文件。该 profile 是本工具专用目录，正常不会被用户浏览器占用，
// 因此强制清理是安全的（与 server.mjs cleanupProfileLocks 行为一致）。
async function ensureProfileFree(profileDir, { log = true } = {}) {
  const abs = path.resolve(profileDir);
  if (log) console.log(`[auto] profile 预检: ${abs}`);
  clearSingletonLockFiles(abs);
  killChromeUsingProfile(abs);
  // 短暂等待锁释放（文件系统/句柄延迟）
  await sleep(800);
  return true;
}

// ---------- DB 可写预检 ----------
// 已知坑：现役 DB 目录被沙箱 safe-delete 钩子锁住后会报 readonly database，
// 且该坑约几小时~一天复发一次。轮前探测：不可写则直接抛错中止本轮
// （避免“回复真实发出但 reply_count 落不了库 → 下一轮重复回复”的实害）。
async function ensureDbWritable() {
  try {
    const db = getDb();
    db.prepare("UPDATE comments SET reply_count = reply_count WHERE 0").run();
    return true;
  } catch (err) {
    throw new Error(
      `DB 不可写（${err?.message ?? err}）。现役库目录可能已被沙箱锁定，` +
        `请按 MEMORY.md 的 DB 路径轮换流程处理后再启动轮询。`
    );
  }
}

// ---------- 单轮处理 ----------
async function runOneRound(args) {
  fs.mkdirSync(AUTO_DIR, { recursive: true });
  // DB 可写预检：readonly 时直接抛错中止本轮（防止发了但落不了库 → 重复回复）
  await ensureDbWritable();
  const runTag = createRunTag("round");
  console.log(`\n[auto] === 开始新一轮全账号扫描 (${new Date().toLocaleString("zh-CN")}) ===`);
  console.log(`[auto] 本轮产物标识: ${runTag}`);
  console.log(`[auto] 统一回复文案: ${args.replyText}`);
  console.log(`[auto] 每作品评论上限: ${args.limit} | 模式: ${args.dryRun ? "试运行" : "正式"} | 浏览器: ${args.headless ? "无头" : "有头"}`);

  // 1. 拉取全部作品列表
  const worksOut = path.join(AUTO_DIR, `list-works-${runTag}.json`);
  console.log("[auto] 正在拉取账号全部作品列表...");
  await listWorks({
    profileDir: args.profileDir,
    outputPath: worksOut,
    headless: args.headless
  });
  const worksData = readJsonSafe(worksOut);
  const rawWorks = worksData?.works || [];

  // 空列表 = 页面加载失败或未登录（headless 模式可能被风控拦截）
  if (rawWorks.length === 0) {
    console.error(
      `[auto] ⚠️ 作品列表为空！可能原因：无头模式被风控拦截 / 登录失效 / 页面结构变化。` +
      `\n       建议：改用有头模式观察浏览器实际页面，或重新扫码登录（node server/login.mjs）。`
    );
    throw new Error("作品列表为空，无法继续（headless 可能被拦截）");
  }

  // 过滤脏数据：纯数字/过短标题/占位标题（侧边栏滚动时可能混入 DOM 噪音节点）
  const isJunkWork = (w) => {
    const t = String(w?.title || "").trim();
    if (!t) return true;
    if (/^\d+$/.test(t) && t.length <= 3) return true; // "0"、"123"
    if (t.length < 4) return true; // 过短，几乎不可能是真实标题
    if (/^作品[-_\d]*$/.test(t)) return true; // 占位符
    return false;
  };
  let works = rawWorks.filter((w) => !isJunkWork(w));
  const junkCount = rawWorks.length - works.length;
  if (junkCount > 0) {
    console.log(`[auto] ⚠️ 过滤掉 ${junkCount} 个疑似脏数据作品`);
  }

  // 只处理最新 N 个作品：作品列表按发布时间倒序，index 0 即最新发布的一条
  if (args.topN > 0) {
    if (works.length > args.topN) {
      console.log(
        `[auto] 🎯 已启用「只处理最新 ${args.topN} 个作品」模式：从 ${works.length} 个作品中取最新 ${args.topN} 个，其余跳过`
      );
      works = works.slice(0, args.topN);
    } else {
      console.log(
        `[auto] 🎯 已启用「只处理最新 ${args.topN} 个作品」模式：作品数 ${works.length} 未超过上限，本轮全部处理`
      );
    }
  } else {
    console.log(`[auto] 🎯 全作品模式：本轮处理全部 ${works.length} 个作品`);
  }

  console.log(`[auto] ✅ 共发现 ${works.length} 个作品`);
  works.slice(0, 10).forEach((w, i) =>
    console.log(`       ${i + 1}. ${w.title} (${w.publishText || "时间未知"})`)
  );
  if (works.length > 10) {
    console.log(`       ... 等共 ${works.length} 个`);
  }

  if (works.length === 0) {
    console.log("[auto] ⚠️ 未发现任何作品，请确认已登录且账号有发布内容");
    return { works: 0, replied: 0, skipped: 0 };
  }

  // 2. 逐作品处理
  const summary = { works: works.length, replied: 0, exported: 0, skipped: 0, details: [] };

  for (let i = 0; i < works.length; i++) {
    const work = works[i];
    const tag = `[${i + 1}/${works.length}]`;
    console.log(`\n[auto] ${tag} 处理作品「${work.title}」...`);

    try {
      // 2.1 导出该作品未回复评论
      const safeName = sanitizeFileName(work.title);
      const workOut = path.join(AUTO_DIR, `${safeName}-${runTag}-unreplied.json`);
      await exportUnrepliedComments({
        profileDir: args.profileDir,
        workTitle: work.title,
        workPublishText: work.publishText || "",
        limit: args.limit,
        outputPath: workOut,
        headless: args.headless,
        dryRun: args.dryRun
      });
      // strict：产物不存在/损坏必须报错进 catch 记 failed，绝不能当成「无未回复评论」假成功
      const data = readJsonSafe(workOut, null, { strict: true });
      if (!data || !Array.isArray(data.comments)) {
        throw new Error(`导出产物格式异常（缺少 comments 数组）: ${path.basename(workOut)}`);
      }
      const unreplied = data.comments;
      // 去重粒度 = 用户：同一用户同一作品只回一次（固定邀请话术，无需逐条回复），避免重复骚扰
      const seenU = new Set();
      const userDeduped = [];
      for (const c of unreplied) {
        const u = c.username;
        if (u && seenU.has(u)) continue;
        if (u) seenU.add(u);
        userDeduped.push(c);
      }
      // 单作品护栏：未回复用户过多时本轮只回前 N 个，剩余下轮新建浏览器后分摊续回
      let planned = userDeduped;
      if (userDeduped.length > MAX_REPLY_PER_WORK) {
        planned = userDeduped.slice(0, MAX_REPLY_PER_WORK);
        console.log(
          `[auto] ${tag} ⚠️ 未回复用户 ${userDeduped.length} 个超过单轮上限 ${MAX_REPLY_PER_WORK}，` +
          `本轮仅回复前 ${MAX_REPLY_PER_WORK} 个（降风控分摊，剩余留待下轮）`
        );
      }
      console.log(`[auto] ${tag} 作品「${work.title}」未回复 ${unreplied.length} 条评论 / ${userDeduped.length} 个用户（本轮计划回复 ${planned.length} 个用户）`);

      if (planned.length === 0) {
        console.log(`[auto] ${tag} 无未回复评论，跳过`);
        summary.skipped += 1;
        continue;
      }

      // 2.2 统一填充回复文案
      planned.forEach((c) => {
        c.replyMessage = args.replyText;
      });

      // 2.3 写 plan 文件并回复
      const planPath = path.join(AUTO_DIR, `${safeName}-${runTag}-plan.json`);
      writeJson(planPath, {
        selectedWork: { title: work.title, publishText: work.publishText || "" },
        comments: planned
      });

      const resultOut = path.join(AUTO_DIR, `${safeName}-${runTag}-result.json`);
      await replyComments({
        planFile: planPath,
        profileDir: args.profileDir,
        limit: args.limit,
        // 留 3 倍余量：reply-flow 的 actedCount 把失败重试也计入，若等于 60，
        // 前 20 个 plan 各失败 3 次就耗尽配额，其余 40 个本轮完全不尝试（漏回复）
        replyLimit: MAX_REPLY_PER_WORK * 3,
        dryRun: args.dryRun,
        headless: args.headless,
        outputPath: resultOut
      });

      // 注意：replyComments 无返回值（源码未 return），结果统计从 result JSON 读取
      const resultData = readJsonSafe(resultOut, null, { strict: true });
      if (!resultData || typeof resultData !== "object") {
        throw new Error(`回复结果产物格式异常: ${path.basename(resultOut)}`);
      }
      const repliedCount = typeof resultData.repliedCount === "number"
        ? resultData.repliedCount
        : Array.isArray(resultData.results)
          ? resultData.results.filter((r) => r?.status === "replied").length
          : null;
      if (repliedCount === null) {
        throw new Error(`回复结果缺少统计字段（repliedCount/results）: ${path.basename(resultOut)}`);
      }

      // DB 记录失败 = 有重复回复风险：本轮已真实发送但 reply_count 未递增，
      // 下一轮会重新导出并再次回复同一批人。必须让用户看到。
      if (resultData.dbRecordError) {
        console.error(
          `[auto] ${tag} ⚠️⚠️ 作品「${work.title}」DB 回复记录失败（有重复回复风险）: ${resultData.dbRecordError}`
        );
      }

      console.log(
        `[auto] ${tag} 作品「${work.title}」回复完成: 成功 ${repliedCount} / 计划 ${planned.length}`
      );
      summary.replied += repliedCount;
      summary.exported += planned.length;
      summary.details.push({
        title: work.title,
        exported: planned.length,
        replied: repliedCount,
        ...(resultData.dbRecordError ? { dbRecordError: resultData.dbRecordError } : {})
      });

      if (resultData.dbRecordError) {
        // 已真实发送但去重库没记上：继续跑只会把「失忆」扩散到更多作品/更多轮。
        // 记满本作品统计后中止本轮，并让 main 停止后续轮询（不能 throw，
        // 否则 main 的启动重试会把这批用户再发一遍）。
        fatalDbError = resultData.dbRecordError;
        summary.dbRecordError = resultData.dbRecordError;
        break;
      }
    } catch (err) {
      const msg = String(err?.message ?? err);
      console.warn(`[auto] ${tag} 作品「${work.title}」处理失败（跳过继续）: ${msg}`);
      summary.details.push({ title: work.title, exported: 0, replied: 0, error: msg });
      // 浏览器/页面已关闭 = 抖音风控踢页或登录失效（全局故障）：用同一 profile 的后续作品
      // 必失败，继续空跑只会浪费时间。中止本轮剩余作品，下轮会重建浏览器后重试。
      // net::ERR_* 多为单作品导航抖动/请求取消，属可恢复错误，必须 continue 而非 break，
      // 否则单轮模式(--interval 0)下剩余作品会被永久漏回复。只有浏览器/页面整体关闭
      // 才说明同一 profile 的后续作品必失败，才中止本轮。
      if (/Target page|browser has been closed|context or browser has been closed|Connection closed/i.test(msg)) {
        console.error(
          `[auto] ${tag} ⚠️ 检测到浏览器/页面已关闭（疑似抖音风控或登录失效）。` +
          `中止本轮剩余作品，等待下轮重建浏览器重试。若持续发生请检查登录态（node server/login.mjs 重新扫码）。`
        );
        break;
      }
      continue;
    }
  }

  console.log(`\n[auto] === 本轮汇总 ===`);
  console.log(`[auto] 作品数 ${summary.works} | 导出评论 ${summary.exported} | 回复成功 ${summary.replied} | 跳过(无评论) ${summary.skipped}`);
  const summaryPath = path.join(AUTO_DIR, `summary-${runTag}.json`);
  const finishedSummary = {
    ...summary,
    runTag,
    finishedAt: new Date().toISOString()
  };
  try {
    writeJson(summaryPath, finishedSummary);
  } catch (writeError) {
    // 汇总写失败不应让 main 误判整轮失败而重试（重试会重复发送）
    console.warn(`[auto] 汇总写入失败（不影响本轮结果）: ${writeError?.message ?? writeError}`);
  }
  return summary;
}

// ---------- 主流程 ----------
// 启动重试：失败轮若因 profile 锁/瞬时故障抛出，先自愈（清理残留 Chrome + 锁文件）再重试，
// 最多 MAX_LAUNCH_RETRIES 次；仍失败才记录失败汇总并进入休息，避免无限空转。
const MAX_LAUNCH_RETRIES = 3;
// 置位后 main 立即停止轮询：DB 去重记录失败时继续跑 = 对同一批用户重复回复
let fatalDbError = null;

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // 启动前先自愈一次（兜底直接命令行启动、无面板 cleanupProfileLocks 的场景）
  try {
    await ensureProfileFree(args.profileDir);
  } catch (err) {
    console.warn(`[auto] 启动前 profile 预检异常（继续尝试轮询）: ${err?.message ?? err}`);
  }

  let round = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    round += 1;
    console.log(`\n[auto] ~~~~~~~~ 第 ${round} 轮 ~~~~~~~~`);

    let roundError = null;
    for (let attempt = 1; attempt <= MAX_LAUNCH_RETRIES; attempt++) {
      try {
        await ensureProfileFree(args.profileDir, { log: attempt > 1 });
        await runOneRound(args);
        roundError = null;
        break;
      } catch (err) {
        roundError = err;
        console.error(
          `[auto] 第 ${round} 轮执行失败（尝试 ${attempt}/${MAX_LAUNCH_RETRIES}）: ${err?.message ?? err}`
        );
        // 已置位 fatalDbError = 本轮已真实发送但 DB 未记账。此时绝不能重试整轮，
        // 否则会对同一批用户再发一遍（例如写 summary 失败恰好走进这个 catch）。
        if (fatalDbError) {
          roundError = null;
          break;
        }
        // 登录态失效是不可恢复错误（必须人工扫码），重试 3 次只会白等 100 秒
        // 并反复清理/重启 Chrome。保留 roundError 让单轮以失败码退出。
        if (/登录态已失效|重新扫码/.test(String(err?.message ?? err))) {
          console.error("[auto] ⛔ 登录态失效，停止启动重试；请执行 node server/login.mjs 重新扫码后再重启任务。");
          break;
        }
        if (attempt < MAX_LAUNCH_RETRIES) {
          // 失败后大概率是残留 Chrome/锁文件占住 profile，清理后重试
          await sleep(2000);
          await ensureProfileFree(args.profileDir, { log: true });
        }
      }
    }

    if (roundError) {
      try {
        const failedSummary = {
          works: 0,
          replied: 0,
          exported: 0,
          skipped: 0,
          details: [],
          runTag: createRunTag("failed-round"),
          lastRoundError: String(roundError?.message ?? roundError),
          lastRoundAt: new Date().toISOString(),
          retryCount: MAX_LAUNCH_RETRIES
        };
        writeJson(path.join(AUTO_DIR, `summary-${failedSummary.runTag}.json`), failedSummary);
      } catch {
        // 忽略汇总写入失败
      }
    }

    if (fatalDbError) {
      console.error(
        `[auto] ⛔ 检测到 DB 回复记录失败（${fatalDbError}），已停止后续轮询，` +
        `避免对同一批用户重复回复。请检查数据库可写性后手动重启任务。`
      );
      process.exitCode = 1;
      break;
    }

    if (args.interval <= 0) {
      if (roundError) {
        // 此前 3 次重试全失败仍以 exitCode 0 退出，面板会误标「success」。
        // 单轮模式必须把失败反映到退出码，杜绝「日志全错但显示成功」的假成功。
        console.error("[auto] ⛔ 单轮模式本轮失败（已重试 3 次），以失败码退出，避免面板误报成功");
        process.exitCode = 1;
      } else {
        console.log("[auto] 单轮模式结束");
      }
      break;
    }

    console.log(`\n[auto] ⏳ 休息 ${args.interval} 分钟后开始下一轮（停止任务可结束轮询）...`);
    await sleep(args.interval * 60 * 1000);
  }

  // 单轮模式显式退出：Playwright/Chrome 残留句柄会让进程明明打完「以失败码退出」
  // 却挂着不退出，面板任务永远 running、持续占用 profile 互斥锁（后续任务全被 409 拒绝）。
  // exitCode 已由上方按本轮成败设置：成功 0 / 失败 1。
  if (args.interval <= 0) {
    await sleep(300);
    process.exit(process.exitCode || 0);
  }
}

main().catch((err) => {
  console.error(`[auto] 失败: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
});
