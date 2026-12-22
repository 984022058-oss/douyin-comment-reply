#!/usr/bin/env node
/**
 * 最近作品数据抓取器（面板「最近回复记录」数据源）
 * 打开创作者中心「内容管理」页 → 滚动加载全部作品 → 解析每个卡片的
 * 标题 / 发布日期 / 评论数 / 播放量 → 保存为 JSON（默认近 20 条）
 *
 * 用法:
 *   node server/recent-works.mjs [--profile <dir>] [--limit 20] [--headless]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROFILE = path.join(__dirname, "..", ".playwright", "douyin-profile");
// 运行产物统一放 runtime/（根目录 recent-works.json 是沙箱会话前的旧文件，可能被 safe-delete 钩子锁住）
const DEFAULT_OUTPUT = path.join(__dirname, "..", "comments-output", "runtime", "recent-works.json");
const CONTENT_MANAGE_URL = "https://creator.douyin.com/creator-micro/content/manage";

function parseArgs(argv) {
  const args = { profileDir: DEFAULT_PROFILE, limit: 20, headless: true, output: DEFAULT_OUTPUT };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--profile":
        args.profileDir = path.resolve(argv[++i] || DEFAULT_PROFILE);
        break;
      case "--limit": {
        const raw = argv[++i];
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 1 || value > 5000) {
          throw new Error(`--limit 不合法: ${raw}（应为 1-5000 的数字）`);
        }
        args.limit = value;
        break;
      }
      case "--headless":
        args.headless = true;
        break;
      case "--no-headless":
        args.headless = false;
        break;
      case "--out":
        args.output = path.resolve(argv[++i] || DEFAULT_OUTPUT);
        break;
      default:
        throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

/** 从单个作品卡片的 innerText 行中解析字段 */
function parseCardLines(lines) {
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  // 按钮/状态词（排除用，不能包含"分享"等标题常见词）
  const BUTTON_WORDS = ["编辑作品", "设置权限", "作品置顶", "删除作品", "已发布", "审核中", "未通过"];
  const titleLine = clean.find(
    (l) =>
      l.length > 4 &&
      !/^\d+:\d+/.test(l) &&
      !/\d{4}年\d{1,2}月\d{1,2}日/.test(l) &&
      !BUTTON_WORDS.some((w) => l.includes(w))
  );
  const dateLine = clean.find((l) => /\d{4}年\d{1,2}月\d{1,2}日/.test(l));
  const commentIdx = clean.findIndex((l) => l === "评论");
  const playIdx = clean.findIndex((l) => l === "播放");
  const likeIdx = clean.findIndex((l) => l === "点赞");

  const title = titleLine ? titleLine.replace(/^\d+:\d+\s*/, "").trim() : "";
  // 过滤空/占位标题
  if (!title || title === "无作品描述" || /^作品\d+$/.test(title)) {
    return null;
  }

  return {
    title,
    publishText: dateLine || "",
    commentCount: commentIdx >= 0 && clean[commentIdx + 1] ? Number(clean[commentIdx + 1]) || 0 : 0,
    playCount: playIdx >= 0 && clean[playIdx + 1] ? clean[playIdx + 1] : "",
    likeCount: likeIdx >= 0 && clean[likeIdx + 1] ? Number(clean[likeIdx + 1]) || 0 : 0
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`[recent] 正在打开内容管理页... (headless=${args.headless})`);

  const context = await chromium.launchPersistentContext(args.profileDir, {
    headless: args.headless,
    timeout: 60000,
    viewport: { width: 1440, height: 900 }
  });
  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto(CONTENT_MANAGE_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(8000);

    // 滚动加载更多作品（内容管理页为滚动加载列表）
    let prevCount = 0;
    for (let i = 0; i < 15; i++) {
      const count = await page
        .evaluate(() => document.querySelectorAll(".video-card-sfaSzz, [class*='video-card-new-']").length)
        .catch(() => 0);
      if (count >= args.limit) break;
      await page.evaluate(() => window.scrollBy(0, 2500));
      await page.waitForTimeout(1200);
      if (count > 0 && count === prevCount && i > 5) break; // 连续无新增则停止
      prevCount = count;
    }
    await page.waitForTimeout(1500);

    // 提取全部卡片
    const cards = await page.evaluate(() => {
      const normalize = (v = "") => v.replace(/\s+/g, " ").trim();
      const nodes = Array.from(document.querySelectorAll(".video-card-sfaSzz, [class*='video-card-new-']"));
      // 去重（父卡片包含子卡片文本）
      const topLevel = nodes.filter(
        (node) => !nodes.some((other) => other !== node && node.contains(other))
      );
      return topLevel.map((el) => (el.innerText || "").split("\n").map(normalize).filter(Boolean));
    });

    const works = cards
      .map((lines) => parseCardLines(lines))
      .filter((w) => w && w.title);
    console.log(`[recent] 共抓取到 ${works.length} 个作品卡片`);

    const result = {
      fetchedAt: new Date().toISOString(),
      count: works.length,
      works: works.slice(0, args.limit)
    };

    fs.mkdirSync(path.dirname(args.output), { recursive: true });
    // Windows 文件句柄延迟释放会瞬时 EPERM/EBUSY；此前无重试会静默失败，
    // 面板随后读到旧 JSON 显示陈旧数据却看不出失败
    const payload = JSON.stringify(result, null, 2);
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        fs.writeFileSync(args.output, payload, "utf8");
        break;
      } catch (writeError) {
        if ((writeError.code === "EPERM" || writeError.code === "EBUSY") && attempt < 4) {
          const waitMs = 800 * attempt;
          const end = Date.now() + waitMs;
          while (Date.now() < end) { /* busy-wait */ }
          continue;
        }
        throw writeError;
      }
    }
    console.log(`[recent] ✅ 已保存 ${result.count} 条至 ${args.output}`);

    works.slice(0, 5).forEach((w) =>
      console.log(`  - 💬${w.commentCount}  ${(w.title || "").slice(0, 30)}... (${w.publishText})`)
    );
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`[recent] 失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
