#!/usr/bin/env node
/**
 * 抖音创作者中心登录辅助脚本
 * 打开浏览器 → 跳转创作者中心（未登录会显示二维码）→ 扫码登录 → 登录态保存到 profile
 *
 * 用法:
 *   node server/login.mjs [--profile <dir>]
 *
 * 流程:
 *   1. 弹出 Chrome 窗口
 *   2. 自动打开 creator.douyin.com（未登录会跳到登录页，显示二维码）
 *   3. 用户用抖音 App 扫码登录
 *   4. 检测到登录 Cookie 后提示，用户可关闭窗口（登录态已自动保存）
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROFILE = path.join(__dirname, "..", ".playwright", "douyin-profile");
const TARGET_URL = "https://creator.douyin.com/creator-micro/interactive/comment";

// 抖音登录态的核心 Cookie 名称（登录成功后必然存在）
const LOGIN_COOKIE_NAMES = [
  "sessionid",
  "sessionid_ss",
  "sid_guard",
  "passport_csrf_token",
  "passport_auth_status"
];

function parseArgs(argv) {
  let profile = DEFAULT_PROFILE;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile") {
      profile = path.resolve(argv[++i] || DEFAULT_PROFILE);
    }
  }
  return { profile };
}

/** 检查浏览器上下文是否已有抖音登录 Cookie */
async function checkLoginCookie(context) {
  try {
    const cookies = await context.cookies("https://creator.douyin.com");
    return cookies.some((c) =>
      LOGIN_COOKIE_NAMES.some((name) => c.name.toLowerCase() === name)
    );
  } catch {
    return false;
  }
}

async function waitForLogin(context, timeoutMs = 5 * 60 * 1000) {
  const startedAt = Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  console.log("[login] 等待扫码登录中...（最长 5 分钟）");
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await checkLoginCookie(context)) {
        console.log("[login] ✅ 检测到登录 Cookie（sessionid），登录成功！");
        console.log("[login] 登录态已自动保存到 profile，可以关闭浏览器窗口了。");
        return true;
      }
    } catch {
      // 页面导航中，忽略
    }
    await sleep(2500);
  }
  console.log("[login] ⚠️ 等待超时（5 分钟）。若已登录成功，登录态同样已保存，关闭窗口即可。");
  return false;
}

async function main() {
  const { profile } = parseArgs(process.argv.slice(2));
  console.log("[login] profile:", profile);

  console.log("[login] 🚀 正在启动 Chrome 窗口...");
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    timeout: 60000
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.bringToFront().catch(() => {});

  try {
    await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(4000);

    if (await checkLoginCookie(context)) {
      console.log("[login] ✅ 检测到已有登录态，无需扫码，可直接使用！");
      console.log("[login] 窗口保持打开方便确认，可手动关闭。");
      await waitForLogin(context, 30000).catch(() => {});
    } else {
      console.log("\n══════════════════════════════════════════════");
      console.log("  请在弹出的 Chrome 窗口中扫码登录");
      console.log("  （用抖音 App 扫二维码，或账号密码登录）");
      console.log("══════════════════════════════════════════════\n");
      await waitForLogin(context);
    }

    // 保持窗口打开，等用户手动关闭（登录态在 persistent context 中实时保存）
    console.log("[login] 浏览器窗口保持打开，扫码/确认完成后可直接关闭窗口。");
    await new Promise((resolve) => setTimeout(resolve, 10 * 60 * 1000));
  } finally {
    await context.close().catch(() => {});
    console.log("[login] 浏览器已关闭，登录态已保存。");
  }
}

main().catch((err) => {
  console.error("[login] 失败:", err?.message ?? err);
  process.exitCode = 1;
});
