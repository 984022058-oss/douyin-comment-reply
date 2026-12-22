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
      case "--plan": {
        const v = argv[++i];
        if (!v || v.startsWith("--")) throw new Error("Missing value for --plan <file>");
        args.planFile = path.resolve(v);
        break;
      }
      case "--profile": {
        const v = argv[++i];
        if (!v || v.startsWith("--")) throw new Error("Missing value for --profile <dir>");
        args.profileDir = path.resolve(v);
        break;
      }
      case "--limit": {
        const raw = argv[++i];
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 5000) {
          throw new Error(`--limit 不合法: ${raw}（应为 1-5000 的整数）`);
        }
        args.limit = n;
        break;
      }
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
    debug: args.debug,
    // 与 plan 同目录、同名派生，避免固定文件名在多次任务间互相覆盖。
    // 必须无条件追加 -result.json：若 plan 名不以 -plan.json 结尾，直接 replace
    // 会退化成 plan 文件本身，把结果覆盖到 plan 上（第三轮回归修复）。
    outputPath: path.join(
      path.dirname(args.planFile),
      path.basename(args.planFile).replace(/-plan\.json$/i, "") + "-result.json"
    )
  });

  console.log("[reply] 完成");
}

main().catch((err) => {
  console.error(`[reply] 失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
