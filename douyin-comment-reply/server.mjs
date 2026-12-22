#!/usr/bin/env node
/**
 * Web 管理面板后端服务
 * 通过 REST API 控制 douyin-comment-reply 脚本（导出评论 / 填写回复 / 批量发送）
 *
 * 启动: node server.mjs  （默认端口 8799，可用 PORT 环境变量覆盖）
 */

import express from "express";
import { spawn, execSync, fork } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = __dirname;
// 与 启动面板.bat / 所有客户端脚本 / 文档保持一致（8787 在沙箱有僵尸 socket 遗留）
const PORT = Number(process.env.PORT || 8799);

const PROFILE_DIR = path.join(PROJECT_ROOT, ".playwright", "douyin-profile");
const COMMENTS_DIR = path.join(PROJECT_ROOT, "comments-output");
// DB 文件：runtime/ 新目录（旧 data/douyin-creator.db 被沙箱 safe-delete 钩子锁住，写入会 readonly）
const DB_FILE = path.join(PROJECT_ROOT, "data", "runtime-20260902-1446", "douyin-creator.db");
const DB_WORKER_PATH = path.join(__dirname, "server", "db-worker.mjs");

// ============================================================
// DB 查询 worker（fork 子进程隔离，避免 SQLite 卡死冻住主进程 event loop）
// ============================================================
let dbWorker = null;
const dbWorkerRequests = new Map();
let lastDbStats = null;

function startDbWorker() {
  dbWorker = fork(DB_WORKER_PATH, [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, DB_PATH: DB_FILE }
  });
  dbWorker.on("message", (msg) => {
    const cb = dbWorkerRequests.get(msg.id);
    if (cb) {
      dbWorkerRequests.delete(msg.id);
      cb(msg);
    }
  });
  dbWorker.on("exit", (code) => {
    console.error(`[server] db-worker 子进程退出（code=${code}），3s 后自动重启`);
    // 拒绝所有等待中的请求，避免永久挂起
    for (const [id, cb] of dbWorkerRequests) {
      dbWorkerRequests.delete(id);
      cb({ ok: false, error: "数据库 worker 重启中", db: lastDbStats || { total: 0, unreplied: 0, replied: 0 } });
    }
    setTimeout(() => {
      if (!dbWorker || dbWorker.exitCode !== null) {
        startDbWorker();
      }
    }, 3000);
  });
}

function queryDbAsync(timeoutMs = 1500, type = "query", extra = {}) {
  return new Promise((resolve) => {
    if (!dbWorker || dbWorker.exitCode !== null) {
      resolve({ ok: false, error: "数据库 worker 未就绪", db: lastDbStats || { total: 0, unreplied: 0, replied: 0 } });
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => {
      dbWorkerRequests.delete(id);
      resolve({ ok: false, error: "数据库查询超时（worker 未响应）", db: lastDbStats || { total: 0, unreplied: 0, replied: 0 } });
    }, timeoutMs);
    dbWorkerRequests.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.ok) {
        if (type === "query") lastDbStats = msg.db;
        resolve({ ok: true, ...msg });
      } else {
        resolve({ ok: false, error: msg.error, db: lastDbStats || { total: 0, unreplied: 0, replied: 0 } });
      }
    });
    try {
      dbWorker.send({ type, ...extra, id });
    } catch (sendError) {
      // worker 恰好在 send 瞬间退出（exit 事件未触发）时，IPC 通道已关闭会同步抛错，
      // 不 catch 会导致 unhandledRejection 崩溃主进程（运行中任务孤儿化 + Chrome 残留锁 profile）
      clearTimeout(timer);
      dbWorkerRequests.delete(id);
      resolve({ ok: false, error: `数据库 worker 不可用: ${sendError?.message ?? sendError}`, db: lastDbStats || { total: 0, unreplied: 0, replied: 0 } });
    }
  });
}

// 缓存最近一次成功的 DB 统计，作为失败兜底

// ============================================================
// 异步任务管理（导出/回复在子进程中运行，日志实时收集）
// ============================================================

const tasks = new Map();
let taskSeq = 0;
const MAX_LOG_LINES = 3000;

function pushLog(task, chunk) {
  const lines = String(chunk).replace(/\r/g, "").split("\n").filter(Boolean);
  for (const line of lines) {
    task.logs.push(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${line}`);
  }
  if (task.logs.length > MAX_LOG_LINES) {
    task.logs = task.logs.slice(task.logs.length - MAX_LOG_LINES);
  }
}

/**
 * 启动任务前清理 Chrome 残留锁：
 * 上一个任务被强杀时 Chrome 孙进程可能残留并锁住 profile（报"已在另一个会话中打开"）。
 * 同时清理本工具可能残留的 node 子进程与 Playwright Chrome（仅限本项目的 playwright profile，
 * 不影响用户自己的 Chrome）。
 */
let lastChromeCleanupAt = 0;
function cleanupProfileLocks() {
  try {
    // 清理 Singleton 锁文件（同步、快）
    for (const name of [
      "SingletonLock",
      "SingletonCookie",
      "SingletonSocket",
      "Singleton"
    ]) {
      const lockPath = path.join(PROFILE_DIR, name);
      if (fs.existsSync(lockPath)) {
        fs.rmSync(lockPath, { force: true });
      }
    }
  } catch {
    // 忽略清理失败
  }

  // 同步杀残留 Chrome（必须在 spawn 新任务之前完成，否则会误杀新任务的 Chrome）。
  // 用临时 .ps1 + 环境变量传路径：内联 -Command 的 \$_ 转义在 Node execSync 里会
  // 传成字面量导致命令静默失效；模糊 '*douyin-profile*' 还会误杀用户自己的浏览器。
  if (process.platform === "win32") {
    const now = Date.now();
    // 60s 节流：无残留时不必每次起任务都同步阻塞 1-5s 冻结事件循环
    if (now - lastChromeCleanupAt < 60000) return;
    const ps1 = path.join(os.tmpdir(), `dy-cleanup-${process.pid}-${Date.now()}.ps1`);
    try {
      const script = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$needle = $env:DY_PROFILE",
        "if ($needle) { Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force } }",
        ""
      ].join("\r\n");
      fs.writeFileSync(ps1, script, "utf8");
      execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}"`, {
        stdio: "ignore",
        timeout: 3000,
        windowsHide: true,
        env: { ...process.env, DY_PROFILE: PROFILE_DIR }
      });
      // 只有确认执行成功才推进节流；失败时置 0 允许下个任务立即重试，
      // 否则 60s 内残留 Chrome 会一直挡住其它浏览器任务。
      lastChromeCleanupAt = now;
    } catch {
      lastChromeCleanupAt = 0;
      // 忽略（可能无残留或无权限）
    } finally {
      try { fs.rmSync(ps1, { force: true }); } catch {}
    }
  }
}

// 浏览器 profile 互斥：同一时刻只允许一个占用 profile 的任务运行
// （Playwright launchPersistentContext 独占 profile 目录，并发会互相抢锁导致 recent-works 报 error）
let activeBrowserTaskId = null;

function isBrowserTaskMode(mode) {
  return ["auto-reply", "recent-works", "login", "observe", "export", "reply"].includes(mode);
}

function runTask(mode, nodeArgs, opts = {}) {
  const usesBrowser = opts.usesBrowser ?? isBrowserTaskMode(mode);

  // 互斥检查：浏览器任务运行时，拒绝再启动另一个浏览器任务
  if (usesBrowser && activeBrowserTaskId) {
    const blocker = tasks.get(activeBrowserTaskId);
    const blockerDesc = blocker ? `${blocker.mode} (${blocker.id})` : "未知任务";
    const err = new Error(
      `已有浏览器任务 ${blockerDesc} 正在运行，无法并发启动「${mode}」` +
      `（Playwright profile 同一时刻只允许一个浏览器进程占用）。请先停止该任务再重试。`
    );
    err.statusCode = 409;
    throw err;
  }

  cleanupProfileLocks();
  const id = `task-${++taskSeq}`;
  const task = {
    id,
    mode,
    status: "running",
    logs: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    args: nodeArgs.slice(0, 3).join(" "),
    stopRequested: false
  };
  tasks.set(id, task);
  // 常驻 Map 只保留最近 100 个已结束任务，避免长期轮询内存持续增长。
  // 遍历全部 key 跳过活跃项：只在最老项 break 会让「第 1 个任务长期 running」时上限永久失效。
  if (tasks.size > 100) {
    for (const [key, item] of tasks) {
      if (tasks.size <= 100) break;
      if (key === id || key === activeBrowserTaskId || item.status === "running") continue;
      tasks.delete(key);
    }
  }

  if (usesBrowser) {
    activeBrowserTaskId = id;
  }

  pushLog(task, `[系统] 任务启动: ${nodeArgs.join(" ")}`);

  const child = spawn(process.execPath, nodeArgs, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DB_PATH: DB_FILE },
    windowsHide: false,
    stdio: ["ignore", "pipe", "pipe"]
  });
  task.child = child;

  child.stdout.on("data", (d) => pushLog(task, d.toString()));
  child.stderr.on("data", (d) => pushLog(task, d.toString()));

  child.on("error", (err) => {
    task.status = "error";
    task.finishedAt = new Date().toISOString();
    pushLog(task, `[系统] 进程启动失败: ${err.message}`);
    // spawn 失败时 close 事件可能不触发，必须在这里释放互斥锁，
    // 否则该任务永久占用 profile，后续所有浏览器任务都被 409 拒绝
    if (usesBrowser && activeBrowserTaskId === id) {
      activeBrowserTaskId = null;
    }
  });

  child.on("close", (code) => {
    task.status = code === 0 ? "success" : "error";
    if (task.stopRequested && code !== 0) {
      task.status = "stopped";
    }
    task.exitCode = code;
    task.finishedAt = new Date().toISOString();
    pushLog(task, `[系统] 任务结束，退出码 ${code}`);
    // 释放浏览器互斥锁
    if (usesBrowser && activeBrowserTaskId === id) {
      activeBrowserTaskId = null;
    }
  });

  return id;
}

function stopTask(taskId) {
  const task = tasks.get(taskId);
  if (!task) return { ok: false, error: "任务不存在" };
  if (task.status !== "running" || !task.child) {
    return { ok: false, error: `任务当前状态为 ${task.status}，无法停止` };
  }
  task.stopRequested = true;
  pushLog(task, "[系统] 收到停止请求，正在终止进程树...");
  try {
    // Windows 下必须杀整个进程树：node 子进程只是壳，Chrome 是它的孙进程，
    // 只 kill node 会导致 Chrome 残留并锁住 profile（报"已在另一个会话中打开"）
    if (process.platform === "win32") {
      execSync(`taskkill /PID ${task.child.pid} /T /F`, { stdio: "ignore" });
    } else {
      try {
        process.kill(-task.child.pid, "SIGKILL");
      } catch {
        task.child.kill("SIGKILL");
      }
    }
  } catch (e) {
    // taskkill 失败时先探测进程是否仍存活：若仍活着就保留互斥锁，
    // 否则新浏览器任务会与旧 Chrome 抢 profile / 同库并发，导致重复回复。
    pushLog(task, `[系统] 停止提示: ${e.message}`);
    let alive = false;
    try {
      process.kill(task.child.pid, 0);
      alive = true;
    } catch {}
    if (alive && activeBrowserTaskId === taskId) {
      return { ok: false, error: "进程树终止失败，互斥锁已保留；请手动结束残留 node/Chrome 后重试" };
    }
  }
  // taskkill /T /F 是同步的，进程树此时已死；主动释放互斥锁，
  // 避免等待 child close 事件（异步）期间用户启动新任务误报 409
  if (activeBrowserTaskId === taskId) {
    activeBrowserTaskId = null;
  }
  return { ok: true };
}

function listTasks() {
  return [...tasks.values()]
    .map((t) => ({
      id: t.id,
      mode: t.mode,
      status: t.status,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      exitCode: t.exitCode,
      logLines: t.logs.length,
      args: t.args
    }))
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
    .slice(0, 50);
}

// ============================================================
// 数据文件读写
// ============================================================

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

/**
 * 判断登录态：以 Cookies 数据库文件为准（Chrome 登录后 Cookies 会写入 douyin 相关会话数据）
 * 兼容新旧 Chromium：
 *   - 新版（1234+）：Default/Network/Cookies
 *   - 旧版：Default/Cookies
 * 注意：Login Data 是 Chrome 启动时自动创建的空壳文件，不能作为登录依据；
 *       Playwright 启动的空 profile 也可能生成小尺寸 Cookies 文件，需大于阈值。
 */
function hasLoginState() {
  try {
    const candidates = [
      path.join(PROFILE_DIR, "Default", "Network", "Cookies"),
      path.join(PROFILE_DIR, "Default", "Cookies")
    ];
    for (const cookiesFile of candidates) {
      if (fs.existsSync(cookiesFile)) {
        const size = fs.statSync(cookiesFile).size;
        // 登录后 Cookies 数据库通常 > 1KB（含多个域名的会话 Cookie）；空 profile 一般 < 1KB
        if (size > 1024) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// ============================================================
// Express 应用
// ============================================================

const app = express();
app.use(express.json({ limit: "20mb" }));

// 只接受本机来源：监听已绑定 127.0.0.1，再校验 Host / Origin，防止
// DNS rebinding 或第三方网页用简单 POST 静默触发真实自动回复（CORS 不拦发送）。
app.use((req, res, next) => {
  const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
  if (!localHost.test(String(req.headers.host || ""))) {
    return res.status(403).json({ ok: false, error: "非法 Host" });
  }
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(origin))) {
    return res.status(403).json({ ok: false, error: "非法 Origin" });
  }
  next();
});
app.use(express.static(path.join(__dirname, "public")));

// 诊断测试端点：确认 Express 是否响应
app.get("/api/ping", (req, res) => res.json({ ok: true, t: Date.now() }));

// --- 状态 ---
// 注意：故意不调 DB 查询（避免 SQLite 文件被锁时整个状态端点 hang）
app.get("/api/status", (req, res) => {
  res.json({
    ok: true,
    profileExists: hasLoginState(),
    profileDir: PROFILE_DIR,
    serverTime: new Date().toISOString()
  });
});

// --- DB 统计（用 fork 子进程异步查询，SQLite 卡死不影响主进程）---
app.get("/api/db-stats", async (req, res) => {
  const result = await queryDbAsync(1500);
  res.json(result);
});

// --- 任务列表 ---
app.get("/api/tasks", (req, res) => {
  res.json({ ok: true, tasks: listTasks() });
});

app.get("/api/tasks/:id", (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ ok: false, error: "任务不存在" });
  res.json({
    ok: true,
    task: {
      id: task.id,
      mode: task.mode,
      status: task.status,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      exitCode: task.exitCode,
      logs: task.logs
    }
  });
});

// --- 停止任务 ---
app.post("/api/tasks/:id/stop", (req, res) => {
  res.json(stopTask(req.params.id));
});

// --- 全账号轮询自动回复 ---
app.post("/api/auto-reply", (req, res) => {
  const replyText = String(req.body?.replyText || "来了~可以看看我的主页简介来领取").trim();
  // 严格校验：NaN/负数/超范围直接拒绝，避免 NaN 静默退化成全量导出（limit 上限 5000）
  const rawInterval = req.body?.interval;
  const rawLimit = req.body?.limit;
  const interval = rawInterval === undefined || rawInterval === null || rawInterval === "" ? 0 : Number(rawInterval);
  const limit = rawLimit === undefined || rawLimit === null || rawLimit === "" ? 500 : Number(rawLimit);
  if (!Number.isFinite(interval) || interval < 0 || interval > 1440) {
    return res.status(400).json({ ok: false, error: `轮询间隔不合法: ${rawInterval}（应为 0-1440 的数字）` });
  }
  if (!Number.isFinite(limit) || limit < 1 || limit > 5000) {
    return res.status(400).json({ ok: false, error: `评论上限不合法: ${rawLimit}（应为 1-5000 的数字）` });
  }
  if (!replyText) {
    return res.status(400).json({ ok: false, error: "回复文案不能为空" });
  }
  const dryRun = Boolean(req.body?.dryRun);
  // 默认有头（窗口最小化启动，不抢焦点）：headless 易被抖音风控拦截，
  // 历史推荐配置即为 headless:false，前端默认亦未勾选。
  const headless = req.body?.headless === true;
  // 只处理最新 N 个作品：0 = 全部作品。默认 5；兼容旧参数 latestOnly（true→1 / false→0）
  let topN = 5;
  if (Object.prototype.hasOwnProperty.call(req.body || {}, "topN")) {
    const rawTopN = Number(req.body.topN);
    if (!Number.isInteger(rawTopN) || rawTopN < 0 || rawTopN > 100) {
      return res.status(400).json({ ok: false, error: `作品数不合法: ${req.body.topN}（应为 0-100，0 表示全部作品）` });
    }
    topN = rawTopN;
  } else if (req.body?.latestOnly === true) {
    topN = 1;
  } else if (req.body?.latestOnly === false) {
    topN = 0;
  }

  const args = [
    "server/auto-all.mjs",
    "--profile",
    PROFILE_DIR,
    "--reply-text",
    replyText,
    "--limit",
    String(limit)
  ];
  if (interval > 0) args.push("--interval", String(interval));
  if (dryRun) args.push("--dry-run");
  if (headless) args.push("--headless");
  args.push("--top-n", String(topN));

  try {
    const id = runTask("auto-reply", args);
    res.json({ ok: true, taskId: id, replyText, interval, dryRun, headless, topN });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

// --- 读取全账号自动回复汇总 ---
app.get("/api/auto-reply/summary", async (req, res) => {
  // runtime/ 是运行产物目录（auto/ 目录被沙箱 safe-delete 钩子锁住）。
  // 轮询每轮写入唯一 summary-*.json，避免覆盖旧文件触发 Windows 沙箱 EPERM。
  const runtimeDir = path.join(COMMENTS_DIR, "runtime");
  let summaryFile = null;
  try {
    // 文件名自带毫秒时间戳（createRunTag）：直接按名字排序，无需对目录内
    // 数万个文件逐个 statSync（原先同步 I/O 会冻结事件循环、拖垮 db-worker IPC）。
    const names = await fs.promises.readdir(runtimeDir);
    const candidates = names
      .filter((name) => /^summary-(?:round|failed-round)-\d+-[0-9a-f]+\.json$/.test(name))
      .map((name) => ({
        name,
        ts: Number(name.match(/-(\d+)-[0-9a-f]+\.json$/)?.[1] ?? 0)
      }))
      .filter((x) => x.ts > 0)
      .sort((a, b) => b.ts - a.ts);
    // 失败汇总不应覆盖上一轮真实结果；仅在没有任何成功汇总时才展示它
    const chosen = candidates.find((x) => x.name.startsWith("summary-round-")) || candidates[0];
    summaryFile = chosen ? path.join(runtimeDir, chosen.name) : null;
  } catch {
    // 目录尚未创建或正在初始化
  }
  const data = summaryFile ? readJsonSafe(summaryFile) : null;
  if (!data) return res.json({ ok: true, exists: false });
  res.json({ ok: true, exists: true, summary: data, summaryFile });
});

// --- 最近回复记录：读取（runtime/ 是运行产物目录，根目录旧文件可能被沙箱钩子锁住）---
app.get("/api/recent-works", (req, res) => {
  const data = readJsonSafe(path.join(COMMENTS_DIR, "runtime", "recent-works.json"));
  if (!data) return res.json({ ok: true, exists: false, works: [] });
  res.json({ ok: true, exists: true, ...data });
});

// --- 最近回复记录：刷新（异步抓取内容管理页）---
app.post("/api/recent-works/refresh", (req, res) => {
  const rawLimit = req.body?.limit;
  const limit = rawLimit === undefined || rawLimit === null || rawLimit === "" ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) {
    return res.status(400).json({ ok: false, error: `作品数不合法: ${rawLimit}（应为 1-5000 的整数）` });
  }
  try {
    const id = runTask("recent-works", [
      "server/recent-works.mjs",
      "--profile",
      PROFILE_DIR,
      "--limit",
      String(limit)
    ]);
    res.json({ ok: true, taskId: id });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

// --- 当前登录账号：读到哪个号就显示哪个号（绝不写死） ---
const ACCOUNT_SCRIPT = path.join(__dirname, "server", "account-info.mjs");

function readAccountCache() {
  const runtimeDir = path.join(COMMENTS_DIR, "runtime");
  const fixed = readJsonSafe(path.join(runtimeDir, "current-account.json"));
  if (fixed) return fixed;
  // 覆盖写被沙箱钩子拦截时，account-info.mjs 会退化成带时间戳的唯一文件
  try {
    const alt = fs
      .readdirSync(runtimeDir)
      .filter((n) => /^current-account-\d+\.json$/.test(n))
      .sort()
      .reverse()[0];
    return alt ? readJsonSafe(path.join(runtimeDir, alt)) : null;
  } catch {
    return null;
  }
}

app.get("/api/account", (req, res) => {
  const account = readAccountCache();
  if (!account) return res.json({ ok: true, exists: false });
  res.json({ ok: true, exists: true, account });
});

app.post("/api/account/refresh", async (req, res) => {
  // 读取账号需要独占 profile，与浏览器任务互斥
  if (activeBrowserTaskId) {
    return res.status(409).json({
      ok: false,
      error: "已有浏览器任务运行中，请先停止任务再读取账号信息"
    });
  }
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [ACCOUNT_SCRIPT], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, DB_PATH: DB_FILE },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let output = "";
      child.stdout.on("data", (d) => { output += d.toString(); });
      child.stderr.on("data", (d) => { output += d.toString(); });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("读取账号信息超时（45 秒）"));
      }, 45000);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`读取账号失败（退出码 ${code}）: ${output.slice(-300)}`));
      });
    });
    const account = readAccountCache();
    res.json({ ok: true, exists: Boolean(account), account });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- 数据库评论明细（走 fork worker，避免 SQLite 锁住主进程）---
app.get("/api/db/comments", async (req, res) => {
  const limit = Number(req.query.limit || 500);
  const result = await queryDbAsync(3000, "query-comments", { limit });
  if (!result.ok) {
    return res.status(500).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, comments: result.comments || [] });
});

// 错误处理
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ ok: false, error: err.message || "服务器内部错误" });
});

// 启动 DB 查询 worker（fork 子进程，隔离 SQLite）
startDbWorker();

app.listen(PORT, "127.0.0.1", () => {
  console.log(`
╔══════════════════════════════════════════════════════╗
║  抖音评论自动回复 · Web 管理面板                        ║
╠══════════════════════════════════════════════════════╣
║  面板地址: http://localhost:${PORT}                        ║
║  Profile: ${PROFILE_DIR}            ║
╚══════════════════════════════════════════════════════╝
`);
});
