#!/usr/bin/env node
/**
 * 抖音创作者中心登录辅助脚本
 * 打开浏览器 → 跳转创作者中心（未登录会显示二维码）→ 扫码登录 → 登录态保存到 profile
 *
 * 用法:
 *   node server/login.mjs [--profile <dir>] [--force]
 *   --force  清除已有登录 Cookie，强制进入扫码页（换号时用）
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
import { fetchAccountInfo, saveAccountCache } from "./account-info.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROFILE = path.join(__dirname, "..", ".playwright", "douyin-profile");
const TARGET_URL = "https://creator.douyin.com/creator-micro/interactive/comment";

// 抖音登录态的核心 Cookie 名称（登录成功后必然存在）
// passport_csrf_token 在未登录的扫码页也会下发，不能作为登录依据
const LOGIN_COOKIE_NAMES = [
  "sessionid",
  "sessionid_ss",
  "sid_tt",
  "sid_guard",
  "passport_auth_status"
];

function parseArgs(argv) {
  let profile = DEFAULT_PROFILE;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile") {
      profile = path.resolve(argv[++i] || DEFAULT_PROFILE);
    } else if (argv[i] === "--force" || argv[i] === "--relogin") {
      force = true;
    }
  }
  return { profile, force };
}

/** 检查浏览器上下文是否已有抖音登录 Cookie */
async function checkLoginCookie(context) {
  try {
    const cookies = await context.cookies("https://creator.douyin.com");
    // 只按名字判断会把已过期的 sessionid 误判为「已登录」→ 后续自动回复全是空列表。
    // expires 为 Unix 秒；-1 表示会话 cookie（仍有效）。
    return cookies.some((c) =>
      LOGIN_COOKIE_NAMES.some((name) => c.name.toLowerCase() === name) &&
      (c.expires === -1 || c.expires > Date.now() / 1000)
    );
  } catch {
    return false;
  }
}

/** 以页面为准判断是否仍是扫码登录页：Cookie 存在 ≠ 服务端认可登录态 */
async function isLoginPage(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    return /扫码登录|验证码登录|密码登录/.test(text) || /login|passport/i.test(location.href);
  }).catch(() => false);
}

/** 登录成功后把「当前账号」写进缓存，面板即可自动跟着显示（换号无需手动改配置） */
async function captureAccount(page) {
  try {
    await page.goto("https://creator.douyin.com/creator-micro/home", {
      waitUntil: "domcontentloaded",
      timeout: 20000
    });
    await page.waitForTimeout(2500);
    const info = await fetchAccountInfo(page);
    saveAccountCache(info);
    console.log(
      `[login] 已记录当前账号: ${info.nickname || "未识别"}${info.douyinId ? " / 抖音号 " + info.douyinId : ""}`
    );
  } catch (err) {
    console.warn(`[login] 账号信息读取失败（不影响登录）: ${err?.message ?? err}`);
  }
}

async function waitForLogin(context, page, timeoutMs = 15 * 60 * 1000) {
  const startedAt = Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  console.log("[login] 等待扫码登录中...（最长 15 分钟）");
  while (Date.now() - startedAt < timeoutMs) {
    try {
      // 只看 Cookie 名字会在扫码完成前就误报成功（残留 sessionid 未过期但服务端已作废）
      if (!(await isLoginPage(page)) && (await checkLoginCookie(context))) {
        console.log("[login] ✅ 登录成功！登录态已保存到 profile，可以关闭浏览器窗口了。");
        await captureAccount(page);
        return true;
      }
    } catch {
      // 页面导航中，忽略
    }
    await sleep(2500);
  }
  console.log("[login] ⚠️ 等待超时（15 分钟）。若已登录成功，登录态同样已保存，关闭窗口即可。");
  return false;
}

async function main() {
  const { profile, force } = parseArgs(process.argv.slice(2));
  console.log("[login] profile:", profile);

  console.log("[login] 🚀 正在启动 Chrome 窗口...");
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    timeout: 60000
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.bringToFront().catch(() => {});

  try {
    if (force) {
      // 换号：清掉旧登录 Cookie + 站内存储，确保跳转到扫码页而非复用旧登录态
      console.log("[login] 🔄 --force：正在清除旧登录 Cookie（换号）...");
      await context.clearCookies();
      await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
      await page.evaluate(() => {
        try { localStorage.clear(); sessionStorage.clear(); } catch {}
      }).catch(() => {});
      console.log("[login] ✅ 旧登录态已清除，即将进入扫码页。");
    }

    await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(4000);

    const needLogin = await isLoginPage(page);
    if (!needLogin && (await checkLoginCookie(context))) {
      console.log("[login] ✅ 检测到已有登录态，无需扫码，可直接使用！");
      await captureAccount(page);
      console.log("[login] 窗口保持打开方便确认，可手动关闭。");
    } else {
      if (needLogin) {
        console.log("[login] ⚠️ 当前显示的是扫码登录页（Cookie 文件存在但服务端登录态已失效），必须重新扫码。");
      }
      console.log("\n══════════════════════════════════════════════");
      console.log("  请在弹出的 Chrome 窗口中扫码登录");
      console.log("  （用抖音 App 扫二维码，或账号密码登录）");
      console.log("══════════════════════════════════════════════\n");
      await waitForLogin(context, page);
    }

    // 保持窗口打开，等用户手动关闭（登录态在 persistent context 中实时保存）。
    // 此前无条件 sleep 10 分钟会一直占用 profile 互斥锁，导致面板无法启动其它任务。
    console.log("[login] 浏览器窗口保持打开，扫码/确认完成后可直接关闭窗口（最长 15 分钟自动结束）。");
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      context.on("close", finish);
      page.on("close", finish);
      setTimeout(finish, 15 * 60 * 1000);
    });
  } finally {
    await context.close().catch(() => {});
    console.log("[login] 浏览器已关闭，登录态已保存。");
  }
}

main().catch((err) => {
  console.error("[login] 失败:", err?.message ?? err);
  process.exitCode = 1;
});
