#!/usr/bin/env node
/**
 * 回复执行器（Web 面板专用）
 * 包装 comment-workflow.mjs 的 replyComments：
 *   - 自动过滤已回复评论（SQLite reply_count）
 *   - 支持 dry-run 试运行
 *   - 输出详细结果 JSON（reply-comments-result.json）
 *
 * 用法:
 *   node server/reply-cli.mjs --plan <plan.json> --profile <dir> [--limit N] [--dry-run] [--headless] [--video 关键词]
 */

import path from "node:path";
import { replyComments } from "../src/comment-workflow.mjs";

function parseArgs(argv) {
  const args = {
    planFile: "",
    profileDir: "",
    limit: 20,
    dryRun: false,
    headless: false,
    video: "",
    debug: false
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--plan":
        args.planFile = path.resolve(argv[++i] || "");
        break;
      case "--profile":
        args.profileDir = path.resolve(argv[++i] || "");
        break;
      case "--limit":
        args.limit = Number(argv[++i] || 20);
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--headless":
        args.headless = true;
        break;
      case "--video":
        args.video = argv[++i] || "";
        break;
      case "--debug":
        args.debug = true;
        break;
      default:
        throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }

  if (!args.planFile) {
    throw new Error("Missing --plan <file>");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`[reply] plan=${args.planFile}`);
  console.log(`[reply] profile=${args.profileDir}`);
  console.log(`[reply] limit=${args.limit} dryRun=${args.dryRun} headless=${args.headless}`);

  await replyComments({
    planFile: args.planFile,
    profileDir: args.profileDir,
    limit: args.limit,
    dryRun: args.dryRun,
    headless: args.headless,
    debug: args.debug
  });

  console.log("[reply] 完成");
}

main().catch((err) => {
  console.error(`[reply] 失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
