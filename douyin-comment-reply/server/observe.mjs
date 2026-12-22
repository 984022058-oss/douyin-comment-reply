#!/usr/bin/env node
/**
 * 观察用浏览器（保持打开，不自动关闭）
 * 用有头模式打开创作者中心评论页，供用户人工查看页面状态/登录态
 * 手动关闭浏览器窗口后脚本自动结束
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE = path.join(__dirname, "..", ".playwright", "douyin-profile");
const TARGET_URL = "https://creator.douyin.com/creator-micro/interactive/comment";

function parseProfileArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile") {
      const v = argv[i + 1];
      if (!v || v.startsWith("--")) throw new Error("Missing value for --profile <dir>");
      return path.resolve(v);
    }
  }
  return PROFILE;
}

async function main() {
  const profile = parseProfileArg(process.argv.slice(2));
  console.log(`[observe] profile: ${profile}`);
  console.log("[observe] 正在以有头模式打开创作者中心评论页（保持打开，请查看）...");
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    timeout: 60000,
    viewport: { width: 1440, height: 900 }
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.bringToFront().catch(() => {});
  await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(5000);

  const info = await page.evaluate(() => ({
    url: location.href.slice(0, 100),
    hasSelectWork: Array.from(document.querySelectorAll("button, [role='button']")).some(
      (el) => (el.textContent || "").includes("选择作品")
    ),
    hasCaptcha: (document.body.innerText || "").includes("验证") || (document.body.innerText || "").includes("滑块")
  }));
  console.log(`[observe] 页面: ${info.url}`);
  console.log(`[observe] 已登录(找到选择作品按钮): ${info.hasSelectWork}`);
  console.log(`[observe] 出现验证码: ${info.hasCaptcha}`);

  console.log("\n[observe] ═══════════════════════════════════════");
  console.log("[observe]  ✅ 浏览器窗口已打开并保持，请直接查看");
  console.log("[observe]  ✅ 手动关闭浏览器窗口后，脚本自动结束");
  console.log("[observe] ═══════════════════════════════════════");

  // 保持打开：等待窗口被手动关闭
  await new Promise((resolve) => {
    const finish = () => {
      console.log("[observe] 浏览器窗口已关闭，观察结束。");
      resolve();
    };
    context.on("close", finish);
    page.on("close", finish);
    process.on("SIGINT", () => {
      context.close().catch(() => {});
      finish();
    });
  });
}

main().catch((err) => {
  console.error("[observe] 失败:", err?.message ?? err);
  process.exitCode = 1;
});
