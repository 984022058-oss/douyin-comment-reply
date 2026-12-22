#!/usr/bin/env node
/**
 * 读取「当前 profile 实际登录的抖音账号」信息。
 *
 * 两种用法：
 *   1) 命令行独立运行：node server/account-info.mjs
 *      → 启动无头浏览器读创作者中心首页 → 写缓存 → 打印 JSON → 退出
 *   2) 被 login.mjs import：直接对已打开的页面调用 fetchAccountInfo / saveAccountCache
 *
 * 设计要点：账号信息必须「读到哪个号就显示哪个号」，绝不写死。
 * 缓存落在 comments-output/runtime/（沙箱 safe-delete 钩子对该目录的旧文件覆盖写
 * 可能 EPERM，故带退避重试 + 唯一文件兜底）。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
export const PROFILE_DIR = path.join(PROJECT_ROOT, ".playwright", "douyin-profile");
export const ACCOUNT_CACHE_PATH = path.join(PROJECT_ROOT, "comments-output", "runtime", "current-account.json");
const HOME_URL = "https://creator.douyin.com/creator-micro/home";

/** 从已打开的创作者中心页面提取账号信息（纯 DOM/文本，不发任何写操作） */
export async function fetchAccountInfo(page) {
  return page.evaluate(() => {
    const lines = (document.body?.innerText || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const joined = lines.join("\n");
    const isLoginPage =
      /扫码登录|验证码登录|密码登录/.test(joined) || /login|passport/i.test(location.href);
    const idIdx = lines.findIndex((l) => /^抖音号[:：]/.test(l));

    if (isLoginPage) return { ok: false, reason: "login_required", message: "当前是扫码登录页，需先登录" };
    if (idIdx < 0) return { ok: false, reason: "not_identified", message: "未读到账号信息（页面可能未加载完或已改版）" };

    const numAfter = (label) => {
      const i = lines.findIndex((l) => l === label);
      return i >= 0 && /^[\d,\.]+[万wWkK]?$/.test(lines[i + 1] || "") ? lines[i + 1] : "";
    };
    const domNick =
      Array.from(document.querySelectorAll('[class*="nickname"], [class*="user-name"], [class*="userName"]'))
        .map((el) => (el.innerText || "").trim())
        .find((t) => t && t.length < 30 && !/抖音号/.test(t)) || "";

    return {
      ok: true,
      nickname: domNick || (idIdx > 0 ? lines[idIdx - 1] : ""),
      douyinId: lines[idIdx].replace(/^抖音号[:：]\s*/, ""),
      bio: (lines[idIdx + 1] || "").slice(0, 120),
      follows: numAfter("关注"),
      followers: numAfter("粉丝指数") || numAfter("粉丝"),
      likes: numAfter("获赞")
    };
  });
}

function busyWait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* 同步等待文件句柄释放 */ }
}

/** 写缓存；覆盖失败时退化成唯一文件名，读取端会扫描最新 */
export function saveAccountCache(info) {
  const data = {
    ...info,
    fetchedAt: new Date().toISOString(),
    profileDir: PROFILE_DIR
  };
  fs.mkdirSync(path.dirname(ACCOUNT_CACHE_PATH), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      fs.writeFileSync(ACCOUNT_CACHE_PATH, payload, "utf8");
      return data;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY") && attempt < 4) {
        busyWait(800 * attempt);
        continue;
      }
      const alt = ACCOUNT_CACHE_PATH.replace(/\.json$/, `-${Date.now()}.json`);
      fs.writeFileSync(alt, payload, "utf8");
      return data;
    }
  }
  return data;
}

// ---- CLI 入口 ----
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let context = null;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: true,
      timeout: 30000
    });
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(HOME_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3500);
    const info = await fetchAccountInfo(page).catch((e) => ({
      ok: false,
      reason: "evaluate_failed",
      message: String(e?.message ?? e)
    }));
    const saved = saveAccountCache(info);
    console.log("ACCOUNT_INFO=" + JSON.stringify(saved));
  } catch (err) {
    const saved = saveAccountCache({
      ok: false,
      reason: "launch_failed",
      message: String(err?.message ?? err)
    });
    console.log("ACCOUNT_INFO=" + JSON.stringify(saved));
    process.exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
  }
}
