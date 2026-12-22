import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { chromium } from "playwright";

export const DEFAULT_COMMENT_PAGE_URL =
  "https://creator.douyin.com/creator-micro/interactive/comment";
export const DEFAULT_USER_DATA_DIR = path.resolve(".playwright/douyin-profile");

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
  const launchArgs = [];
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
