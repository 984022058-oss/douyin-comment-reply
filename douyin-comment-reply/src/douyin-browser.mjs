import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(MODULE_DIR, "..");

export const DEFAULT_COMMENT_PAGE_URL =
  "https://creator.douyin.com/creator-micro/interactive/comment";
// 基于模块位置而非 process.cwd()：从别的工作目录跑 CLI 时不会打开空 profile
export const DEFAULT_USER_DATA_DIR = path.join(PROJECT_ROOT, ".playwright", "douyin-profile");

const DEFAULT_VIEWPORT = null;

export async function promptForEnter(message) {
  // 非交互环境（如 server.mjs spawn 子进程 stdin 为 ignore）下直接返回，
  // 否则 readline 的 question 永远不回调 → 任务永久挂起、占用 profile 互斥锁
  if (!process.stdin || !process.stdin.isTTY) {
    console.log(message);
    return;
  }

  const terminal = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    await terminal.question(`${message}\n`);
  } finally {
    terminal.close();
  }
}

export function parseViewport(value) {
  if (!value || value === "auto") return null;
  const match = String(value).match(/^(\d+)[xX×](\d+)$/);
  if (!match)
    throw new Error(`Invalid viewport format: "${value}" (expected WIDTHxHEIGHT, e.g. 1440x900)`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

export async function launchPersistentPage(options = {}) {
  const {
    userDataDir = DEFAULT_USER_DATA_DIR,
    headless = false,
    viewport = DEFAULT_VIEWPORT,
    alwaysNewPage = false,
    startMinimized = false,
    bringToFrontAfterLaunch = false
  } = options;

  // 构造启动参数：有头模式 + startMinimized 时，让窗口最小化启动（不抢用户焦点）
  const launchArgs = [
    // 绕过系统代理直连：Chromium 默认继承 Windows 系统代理（127.0.0.1:7897 等），
    // 抖音创作者中心经该代理会被关闭连接（net::ERR_CONNECTION_CLOSED），直连则正常。
    // 国内站点直连更快更稳，也不受代理节点被抖音拒绝的影响。
    "--no-proxy-server",
    // 稳定性参数：低内存/远程会话环境下，有头 Chrome 的 GPU 进程易崩
    // （error_code=63 / STATUS_STACK_OVERFLOW 0xC00000FD），关掉 GPU 加速并放宽共享内存。
    "--disable-gpu",
    "--disable-dev-shm-usage"
  ];
  if (headless === false && startMinimized) {
    launchArgs.push("--start-minimized");
  }

  const launchOptions = { headless, args: launchArgs };
  if (viewport) {
    launchOptions.viewport = viewport;
  } else {
    launchOptions.viewport = null;
  }

  const context = await chromium.launchPersistentContext(userDataDir, launchOptions);
  const page = alwaysNewPage
    ? await context.newPage()
    : (context.pages()[0] ?? (await context.newPage()));

  // 默认不再抢焦点；只有显式开启（登录/观察等需要用户操作的场景）才置前台
  if (bringToFrontAfterLaunch) {
    await page.bringToFront().catch(() => {});
  }

  return { context, page };
}

export async function gotoPage(page, pageUrl, navigationTimeoutMs = 60000) {
  await page.goto(pageUrl, {
    waitUntil: "domcontentloaded",
    timeout: navigationTimeoutMs
  });
  await page.bringToFront().catch(() => {});
}
