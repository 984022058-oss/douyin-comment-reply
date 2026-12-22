import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_COMMENT_PAGE_URL,
  DEFAULT_USER_DATA_DIR,
  launchPersistentPage,
  promptForEnter
} from "./douyin-browser.mjs";
import { getEffectiveTimeout, setReplyFilterDebugEnabled } from "./lib/common.mjs";
import { ensureCommentPageReady, hardRefreshPage } from "./lib/comment-page.mjs";
import {
  captureCommentListFingerprint,
  collectComments,
  switchToAllCommentsFilter,
  waitForCommentListChange
} from "./lib/comment-ops.mjs";
import { replyToComments } from "./lib/reply-flow.mjs";
import { emitResult, loadReplyCommentsFile } from "./lib/result-store.mjs";
import {
  fetchAllWorksWithRetry,
  findTargetWorkWithRetry,
  getSelectedWorkOutput,
  getWorksOutput
} from "./lib/works-panel.mjs";
import {
  getReplyCountMap,
  getUserHistoryMap,
  incrementReplyCount,
  resetReplyCount,
  upsertComments
} from "./lib/db-ops.mjs";

const DEFAULT_NAVIGATION_TIMEOUT_MS = 60000;
const DEFAULT_UI_TIMEOUT_MS = 60000;
const DEFAULT_WORKS_TIMEOUT_MS = 45000;
const DEFAULT_WORKS_IDLE_MS = 5000;
const DEFAULT_COMMENTS_TIMEOUT_MS = 300000;
const DEFAULT_COMMENTS_IDLE_MS = 5000;
const DEFAULT_REPLY_TIMEOUT_MS = 30000;
const DEFAULT_REPLY_SETTLE_MS = 1800;
const DEFAULT_REPLY_TYPE_DELAY_MS = 50;
const DEFAULT_REPLY_LIMIT = 20;
const DEFAULT_EXPORT_LIMIT = 5000;
const DEFAULT_REPLY_FLOW_TIMEOUT_MS = 1800000;
const REPLY_FLOW_TIMEOUT_BUFFER_MS = 60000;
const REPLY_FLOW_TIMEOUT_PER_PLAN_MS = 20000;
const MAX_AUTO_REPLY_FLOW_TIMEOUT_MS = 7200000;

// 产物默认目录基于模块位置，避免命令行从其它 cwd 启动时把结果写偏目录
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, "..");
export const DEFAULT_WORKS_OUTPUT_PATH = path.join(PROJECT_ROOT, "comments-output", "list-works.json");
export const DEFAULT_EXPORT_OUTPUT_PATH = path.join(PROJECT_ROOT, "comments-output", "unreplied-comments.json");
export const DEFAULT_EXPORT_ALL_OUTPUT_PATH = path.join(PROJECT_ROOT, "comments-output", "all-comments.json");
export const DEFAULT_REPLY_OUTPUT_PATH = path.join(PROJECT_ROOT, "comments-output", "reply-comments-result.json");

function buildRuntimeBudget(totalTimeoutMs = 0) {
  if (!totalTimeoutMs) {
    return {
      deadline: null,
      maxRuntimeMs: 0
    };
  }

  return {
    deadline: Date.now() + totalTimeoutMs,
    maxRuntimeMs: totalTimeoutMs
  };
}

function resolveReplyFlowTimeout(replyLimit, replyPlanCount) {
  const targetReplyCount = Math.max(
    1,
    Math.min(replyLimit || replyPlanCount || 1, replyPlanCount || replyLimit || 1)
  );

  return Math.min(
    MAX_AUTO_REPLY_FLOW_TIMEOUT_MS,
    Math.max(
      DEFAULT_REPLY_FLOW_TIMEOUT_MS,
      REPLY_FLOW_TIMEOUT_BUFFER_MS + targetReplyCount * REPLY_FLOW_TIMEOUT_PER_PLAN_MS
    )
  );
}

function extractExtFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\.(\w+)$/);
    return match ? `.${match[1]}` : ".jpg";
  } catch {
    return ".jpg";
  }
}

async function downloadCommentImages(comments, outputPath) {
  const hasImages = comments.some((c) => c.imageUrls?.length > 0);
  if (!hasImages) return;

  const imageDir = path.resolve(path.dirname(outputPath), "comment-images");
  await fs.promises.mkdir(imageDir, { recursive: true });

  let downloaded = 0;
  let failed = 0;

  for (const comment of comments) {
    if (!comment.imageUrls?.length) continue;
    const savedPaths = [];

    for (let i = 0; i < comment.imageUrls.length; i++) {
      const url = comment.imageUrls[i];
      try {
        const response = await fetch(url);
        if (!response.ok) {
          console.warn(`[image] 下载失败 (HTTP ${response.status}): ${url.slice(0, 100)}…`);
          failed += 1;
          continue;
        }

        const buffer = Buffer.from(await response.arrayBuffer());
        const ext = extractExtFromUrl(url);
        const hash = crypto.createHash("md5").update(url).digest("hex").slice(0, 8);
        const safeName = comment.username.replace(/[^\w\u4e00-\u9fff-]/g, "_").slice(0, 20);
        const filename = `${safeName}_${i}_${hash}${ext}`;
        const filePath = path.resolve(imageDir, filename);

        await fs.promises.writeFile(filePath, buffer);
        savedPaths.push(filePath);
        downloaded += 1;
      } catch (err) {
        console.warn(`[image] 下载异常: ${err?.message ?? err}`);
        failed += 1;
      }
    }

    delete comment.imageUrls;
    if (savedPaths.length > 0) {
      comment.imagePaths = savedPaths;
    }
  }

  if (downloaded > 0) {
    console.log(`[image] 已下载 ${downloaded} 张评论图片至 ${imageDir}`);
  }
  if (failed > 0) {
    console.warn(`[image] ${failed} 张图片下载失败`);
  }
}

async function openCommentSession(options = {}) {
  setReplyFilterDebugEnabled(options.debug);

  const runtimeBudget = buildRuntimeBudget(options.timeoutMs || 0);
  const { context, page } = await launchPersistentPage({
    userDataDir: options.profileDir || DEFAULT_USER_DATA_DIR,
    headless: Boolean(options.headless),
    // 自动回复场景：窗口启动时最小化（不抢用户焦点），默认不置前台
    startMinimized: options.startMinimized !== false && !options.headless,
    bringToFrontAfterLaunch: options.bringToFrontAfterLaunch === true
  });

  context.setDefaultTimeout(getEffectiveTimeout(runtimeBudget, DEFAULT_UI_TIMEOUT_MS));
  context.setDefaultNavigationTimeout(
    getEffectiveTimeout(runtimeBudget, DEFAULT_NAVIGATION_TIMEOUT_MS)
  );
  page.setDefaultTimeout(getEffectiveTimeout(runtimeBudget, DEFAULT_UI_TIMEOUT_MS));
  page.setDefaultNavigationTimeout(
    getEffectiveTimeout(runtimeBudget, DEFAULT_NAVIGATION_TIMEOUT_MS)
  );

  await ensureCommentPageReady(page, options.pageUrl || DEFAULT_COMMENT_PAGE_URL, {
    ...runtimeBudget,
    navigationTimeoutMs: DEFAULT_NAVIGATION_TIMEOUT_MS,
    uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
  });

  return {
    context,
    page,
    runtimeBudget
  };
}

async function resolveTargetWork(page, runtimeBudget, workTitle, workPublishText = "") {
  return findTargetWorkWithRetry(page, {
    ...runtimeBudget,
    workTitle,
    workPublishText,
    selectWhenMatched: true,
    timeoutMs: DEFAULT_WORKS_TIMEOUT_MS,
    idleMs: DEFAULT_WORKS_IDLE_MS,
    uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
  });
}

export async function listWorks(options = {}) {
  const outputPath = options.outputPath || DEFAULT_WORKS_OUTPUT_PATH;
  const { context, page, runtimeBudget } = await openCommentSession(options);

  try {
    const works = await fetchAllWorksWithRetry(page, {
      ...runtimeBudget,
      timeoutMs: DEFAULT_WORKS_TIMEOUT_MS,
      idleMs: DEFAULT_WORKS_IDLE_MS,
      uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
    });

    await emitResult(
      {
        pageUrl: options.pageUrl || DEFAULT_COMMENT_PAGE_URL,
        count: works.length,
        works: getWorksOutput(works)
      },
      outputPath
    );
  } finally {
    await context.close();
  }
}

export async function exportUnrepliedComments(options = {}) {
  if (!options.workTitle) {
    throw new Error('Missing work title. Usage: npm run comments:export -- "作品短标题"');
  }

  const outputPath = options.outputPath || DEFAULT_EXPORT_OUTPUT_PATH;
  const { context, page, runtimeBudget } = await openCommentSession(options);

  try {
    const targetWork = await resolveTargetWork(
      page,
      runtimeBudget,
      options.workTitle,
      options.workPublishText || ""
    );

    console.log(`已选中作品：${getSelectedWorkOutput(targetWork).title}`);
    let comments = await collectComments(page, {
      ...runtimeBudget,
      limit: options.limit || DEFAULT_EXPORT_LIMIT,
      timeoutMs: DEFAULT_COMMENTS_TIMEOUT_MS,
      idleMs: DEFAULT_COMMENTS_IDLE_MS,
      uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
    });

    // 兜底：抖音「未回复」筛选偶发返回「暂无符合条件的评论」，但作品实际仍有未回复评论
    // （实测：「未回复」=0 条，而「全部评论」里存在 hasReplyThread=false 的评论）。
    // 此时回退到「全部评论」重新采集，靠下方对账用「页面是否有回复线程」判定真实状态，
    // 只回复真正未回复的用户；已回复的一律跳过，绝不重复骚扰。
    let allModeFallback = false;
    if (comments.length === 0) {
      const switched = await switchToAllCommentsFilter(page, {
        ...runtimeBudget,
        uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
      }).catch(() => null);
      if (switched?.applied) {
        await page.waitForTimeout(1200);
        const allComments = await collectComments(page, {
          ...runtimeBudget,
          filterMode: "all",
          limit: options.limit || DEFAULT_EXPORT_LIMIT,
          timeoutMs: DEFAULT_COMMENTS_TIMEOUT_MS,
          idleMs: DEFAULT_COMMENTS_IDLE_MS,
          uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
        });
        if (allComments.length > 0) {
          console.log(
            `[comment] 「未回复」筛选为空，已回退「全部评论」采集到 ${allComments.length} 条，由对账只回真正未回复的用户`
          );
          comments = allComments;
          allModeFallback = true;
        }
      }
    }

    const selectedWorkOutput = getSelectedWorkOutput(targetWork) ?? { title: "" };
    const includeHistory = !options.noHistory;

    // 在写入当前批次之前查询历史 & 回复次数，确保数据只含过去记录
    let historyMap = new Map();
    let replyCountMap = new Map();
    try {
      if (includeHistory) {
        historyMap = getUserHistoryMap(comments.map((c) => c.username));
      }
      replyCountMap = getReplyCountMap(
        selectedWorkOutput.title,
        comments.map((c) => ({ username: c.username }))
      );
    } catch (dbError) {
      console.warn(`[db] 查询历史/回复次数失败（不影响主流程）: ${dbError?.message ?? dbError}`);
    }

    // 过滤已回复评论 + DB 双向对账（关键）：
    // 本工具在页面「未回复」筛选下收集评论（collectComments 默认 filterMode=unreplied），
    // 因此这里的每条评论都是抖音「未回复」列表中的。但有两种历史数据异常需要纠正：
    //
    // A) DB 标已回复（reply_count>=1）但抖音端实际未回复（点击即计成功的误标）
    //    → 以抖音页面为准：重置 DB 计数为 0，让评论重新纳入导出、重新回复。
    //
    // B) 抖音端已有回复（评论块出现「查看N条回复」）但 DB 标未回复
    //    → 实际已回复（可能是历史发送成功但计数丢失，或列表未实时刷新）
    //    → 标记 DB reply_count=1 并跳过导出，防止重复回复同一用户。
    // 以「用户」为去重粒度：同一用户同一作品只回复一次（固定邀请话术，无需逐条回复）。
    // 预聚合每用户的「已回复计数」与「页面是否已有回复线程」，供下方对账使用。
    const userReplied = new Map();
    const userHasThread = new Map();
    for (const c of comments) {
      if (!c.username) continue;
      if ((replyCountMap.get(c.username) ?? 0) >= 1) userReplied.set(c.username, true);
      if (c.hasReplyThread === true) userHasThread.set(c.username, true);
    }

    const exportComments = [];
    let skipped = 0;
    let reconciled = 0;
    let markedReplied = 0;
    for (const c of comments) {
      const u = c.username;
      // 极少数无用户名评论按原样导出，不计入去重
      if (!u) {
        exportComments.push(c);
        continue;
      }
      const alreadyReplied = userReplied.get(u) === true;
      const hasThread = userHasThread.get(u) === true;
      if (hasThread) {
        // 页面已有回复线程 = 客观已回复：无论 DB 是否已标记，一律跳过。
        // 关键修复：此前仅在 !alreadyReplied 时跳过，hasThread && alreadyReplied 会落到
        // 下方「情况 A」把 reply_count 清零后重新导出 → 抖音列表刷新延迟时会对刚回复过
        // 的用户再发一次（重复骚扰 / 触发风控）。
        if (!alreadyReplied) {
          // 情况 B：页面显示已有回复但 DB 未计数 → 补标记
          try {
            // dry-run 只模拟，不得改动去重库（否则试运行会污染 reply_count）
            const changes = options.dryRun ? 0 : incrementReplyCount(selectedWorkOutput.title, u);
            if (changes > 0) {
              markedReplied += 1;
            }
          } catch (dbError) {
            console.warn(`[db] 标记回复计数失败: ${dbError?.message ?? dbError}`);
          }
          userReplied.set(u, true);
        }
        skipped += 1;
        continue;
      }
      if (alreadyReplied) {
        // 情况 A：DB 误标但页面「未回复」列表中出现 → 重置该用户计数并重新导出。
        // 注意：该结论只在「未回复」筛选模式下成立。回退到「全部评论」时列表里必然包含
        // 已回复评论，此时 DB 标已回复应视为真实已回复，直接跳过，绝不能重置后重发。
        if (allModeFallback) {
          skipped += 1;
          continue;
        }
        try {
          // dry-run 只模拟，绝不把已回复计数清零
          const changes = options.dryRun ? 0 : resetReplyCount(selectedWorkOutput.title, u);
          if (changes > 0) {
            reconciled += 1;
          }
        } catch (dbError) {
          console.warn(`[db] 重置评论计数失败: ${dbError?.message ?? dbError}`);
        }
        userReplied.set(u, false);
      }
      exportComments.push(c);
    }
    if (markedReplied > 0) {
      console.log(
        `[db] ⚠️ 对账发现 ${markedReplied} 条评论抖音端已有回复但库中未计数，已标记为已回复并跳过（防止重复回复）`
      );
    }
    if (reconciled > 0) {
      console.warn(
        `[db] ⚠️ 对账发现 ${reconciled} 条评论被历史误标为已回复（抖音端实际未回复），已重置计数并重新纳入导出`
      );
    }
    if (skipped > 0) {
      console.log(`[db] 过滤掉 ${skipped} 条已回复过的评论`);
    }

    await downloadCommentImages(exportComments, outputPath);

    await emitResult(
      {
        selectedWork: selectedWorkOutput,
        count: exportComments.length,
        comments: exportComments.map((comment) => {
          const entry = {
            username: comment.username,
            commentText: comment.commentText,
            replyMessage: ""
          };
          if (comment.imagePaths?.length > 0) {
            entry.imagePaths = comment.imagePaths;
          }
          if (includeHistory) {
            entry.history = historyMap.get(comment.username) ?? [];
          }
          return entry;
        })
      },
      outputPath
    );

    try {
      // dry-run 只模拟，不向去重库写入任何行
      if (!options.dryRun) {
        upsertComments(
          selectedWorkOutput.title,
          comments.map((c) => ({
            username: c.username,
            commentText: c.commentText,
            replyMessage: null
          }))
        );
      }
    } catch (dbError) {
      console.warn(`[db] 写入评论失败（不影响主流程）: ${dbError?.message ?? dbError}`);
    }
  } finally {
    await context.close();
  }
}

export async function exportAllComments(options = {}) {
  if (!options.workTitle) {
    throw new Error('Missing work title. Usage: npm run comments:export-all -- "作品短标题"');
  }

  const outputPath = options.outputPath || DEFAULT_EXPORT_ALL_OUTPUT_PATH;
  const { context, page, runtimeBudget } = await openCommentSession(options);

  try {
    // 强制刷新（清空 HTTP 缓存，等价于 Ctrl+Shift+R），确保拿到最新评论数据。
    // 必须在选作品之前刷新，刷新后 SPA 状态重置，选作品后不再刷新。
    await hardRefreshPage(page, {
      navigationTimeoutMs: DEFAULT_NAVIGATION_TIMEOUT_MS
    });
    // 刷新后等"选择作品"按钮出现，确认页面已恢复就绪
    await page
      .locator('button:has-text("选择作品"), [role="button"]:has-text("选择作品")')
      .first()
      .waitFor({ state: "visible", timeout: DEFAULT_UI_TIMEOUT_MS });

    // 等页面自动加载默认作品的评论（最多 8 秒），拿到稳定「旧指纹」
    await waitForCommentListChange(page, "", 8000).catch(() => {});
    const preSelectionFingerprint = await captureCommentListFingerprint(page).catch(() => "");

    const targetWork = await resolveTargetWork(
      page,
      runtimeBudget,
      options.workTitle,
      options.workPublishText || ""
    );

    console.log(`已选中作品：${getSelectedWorkOutput(targetWork).title}`);

    // 等评论列表从「旧指纹」切换到目标作品内容
    await waitForCommentListChange(page, preSelectionFingerprint, 10000).catch(() => {});

    const comments = await collectComments(page, {
      ...runtimeBudget,
      filterMode: "all",
      limit: options.limit || DEFAULT_EXPORT_LIMIT,
      timeoutMs: DEFAULT_COMMENTS_TIMEOUT_MS,
      idleMs: DEFAULT_COMMENTS_IDLE_MS,
      uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
    });

    const selectedWorkOutput = getSelectedWorkOutput(targetWork) ?? { title: "" };
    const includeHistory = !options.noHistory;

    // 在写入当前批次之前查询历史 & 回复次数，确保数据只含过去记录
    let historyMap = new Map();
    let replyCountMap = new Map();
    try {
      if (includeHistory) {
        historyMap = getUserHistoryMap(comments.map((c) => c.username));
      }
      replyCountMap = getReplyCountMap(
        selectedWorkOutput.title,
        comments.map((c) => ({ username: c.username }))
      );
    } catch (dbError) {
      console.warn(`[db] 查询历史/回复次数失败（不影响主流程）: ${dbError?.message ?? dbError}`);
    }

    // 过滤掉已回复过的评论（同一用户在同一作品下已回复则整体跳过）
    const exportComments = comments.filter((c) => {
      if (!c.username) return true;
      return (replyCountMap.get(c.username) ?? 0) < 1;
    });
    const skipped = comments.length - exportComments.length;
    if (skipped > 0) {
      console.log(`[db] 过滤掉 ${skipped} 条已回复过的评论`);
    }

    await downloadCommentImages(exportComments, outputPath);

    await emitResult(
      {
        selectedWork: selectedWorkOutput,
        count: exportComments.length,
        comments: exportComments.map((comment) => {
          const entry = {
            username: comment.username,
            commentText: comment.commentText
          };
          if (comment.imagePaths?.length > 0) {
            entry.imagePaths = comment.imagePaths;
          }
          if (includeHistory) {
            entry.history = historyMap.get(comment.username) ?? [];
          }
          return entry;
        })
      },
      outputPath
    );

    try {
      upsertComments(
        selectedWorkOutput.title,
        comments.map((c) => ({
          username: c.username,
          commentText: c.commentText,
          replyMessage: null
        }))
      );
    } catch (dbError) {
      console.warn(`[db] 写入评论失败（不影响主流程）: ${dbError?.message ?? dbError}`);
    }
  } finally {
    await context.close();
  }
}

export async function replyComments(options = {}) {
  if (!options.planFile) {
    throw new Error("Missing plan file. Usage: npm run comments:reply -- plan.json");
  }

  const replyCommentsSource = await loadReplyCommentsFile(options.planFile);
  const allReplyPlans = replyCommentsSource.plans ?? [];
  const selectedWorkHint = replyCommentsSource.selectedWork;

  if (!selectedWorkHint?.title) {
    throw new Error("Reply plan file must contain selectedWork.title.");
  }

  // 过滤已回复用户 + 同一用户只回复一次（去重粒度为「用户」，杜绝重复骚扰）
  let replyPlans = allReplyPlans;
  try {
    const replyCountMap = getReplyCountMap(
      selectedWorkHint.title,
      allReplyPlans.map((p) => ({ username: p.username }))
    );
    const seenUsers = new Set();
    const skippedByCount = [];
    const deduped = [];
    for (const plan of allReplyPlans) {
      const u = plan.username;
      if (u && seenUsers.has(u)) continue; // 同一用户只保留第一条评论用于回复
      if (u) seenUsers.add(u);
      const count = u ? replyCountMap.get(u) ?? 0 : 0;
      if (count >= 1) {
        skippedByCount.push({ username: u, replyCount: count });
        continue;
      }
      deduped.push(plan);
    }
    replyPlans = deduped;
    if (skippedByCount.length > 0) {
      console.log(`[db] 跳过 ${skippedByCount.length} 个已回复过的用户`);
    }
  } catch (dbError) {
    console.warn(`[db] 查询回复次数失败（继续使用全部计划）: ${dbError?.message ?? dbError}`);
  }

  const outputPath = options.outputPath || DEFAULT_REPLY_OUTPUT_PATH;
  // 回复尝试上限与「每作品导出上限」解耦：导出 limit 可能被面板设得很小，
  // 复用它会让前几次失败/跳过就提前 break（漏回复）。调用方显式传 replyLimit。
  const replyLimit = options.replyLimit ?? options.limit ?? DEFAULT_REPLY_LIMIT;
  const keepBrowserOpenAfterRun = Boolean(options.keepOpen || options.dryRun) && !options.headless;
  const replyFlowTimeoutMs = resolveReplyFlowTimeout(replyLimit, replyPlans.length);
  const { context, page, runtimeBudget } = await openCommentSession(options);

  try {
    const targetWork = await resolveTargetWork(
      page,
      runtimeBudget,
      selectedWorkHint.title,
      selectedWorkHint.publishText || ""
    );

    console.log(`已选中作品：${getSelectedWorkOutput(targetWork).title}`);
    const replySummary = await replyToComments(page, {
      ...runtimeBudget,
      replyPlans,
      selectedWork: targetWork,
      replyLimit,
      replyDryRun: Boolean(options.dryRun),
      replyTimeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
      replySettleMs: DEFAULT_REPLY_SETTLE_MS,
      replyTypeDelayMs: DEFAULT_REPLY_TYPE_DELAY_MS,
      timeoutMs: replyFlowTimeoutMs,
      idleMs: DEFAULT_COMMENTS_IDLE_MS,
      uiTimeoutMs: DEFAULT_UI_TIMEOUT_MS
    });

    const selectedWorkOutput = getSelectedWorkOutput(targetWork);
    const workTitleForDb = selectedWorkOutput?.title ?? selectedWorkHint.title;

    // 先写 DB（去重依据），再落结果文件：
    // 若 DB 写入失败而静默继续，成功回复的评论 reply_count 未递增，
    // 下一轮会被重新导出并再次回复同一批用户（重复骚扰 + 触发风控）。
    let dbRecordError = null;
    try {
      // dry-run 只模拟不发送：不把 replyMessage 写入 DB（避免污染去重数据，
      // 否则未真实回复的评论会带文案残留在库中，混淆「已回复」判断）
      const dbRows = replyPlans.map((plan) => ({
        username: plan.username,
        commentText: plan.commentText,
        replyMessage: options.dryRun ? null : plan.replyMessage
      }));
      // dry-run 只模拟，不向去重库写入任何行（repliedResults 为空，也不会递增计数）
      if (!options.dryRun) upsertComments(workTitleForDb, dbRows);

      // 对本次实际成功回复的评论，在数据库中递增 reply_count。
      // 必须用 plan 里的 username/commentText：页面上 fuzzy 匹配到的正文可能与库里（导出 JSON）不完全一致，
      // 若用快照字符串 UPDATE 会 0 行，reply_count 不增，导致同一评论被反复导出、反复回复。
      const planById = new Map(replyPlans.map((p) => [p.id, p]));
      // dry-run 显式置空：绝不递增 reply_count（不依赖「dry-run 不产生 replied」的隐式保证）
      const repliedResults = options.dryRun
        ? []
        : replySummary.results.filter((r) => r.status === "replied");
      let updatedRows = 0;
      let missedRows = 0;
      for (const r of repliedResults) {
        const plan = r.replyPlanId != null ? planById.get(r.replyPlanId) : null;
        const username = plan?.username ?? r.username;
        const commentText = plan?.commentText ?? r.commentText;
        const changes = incrementReplyCount(workTitleForDb, username);
        if (changes > 0) {
          updatedRows += 1;
        } else {
          missedRows += 1;
        }
      }
      if (updatedRows > 0) {
        console.log(`[db] 已更新 ${updatedRows} 条评论的回复计数`);
      }
      if (missedRows > 0) {
        console.warn(
          `[db] 有 ${missedRows} 条成功回复未在库中匹配到行（reply_count 未增加），请核对作品标题与导出 plan 是否一致`
        );
      }
      if (repliedResults.length > 0 && (updatedRows + missedRows) < repliedResults.length) {
        // 理论上不应发生：所有 replied 结果都应尝试更新
        dbRecordError = `计数更新不完整：${updatedRows} 成功 / ${missedRows} 未匹配 / ${repliedResults.length} 总 replied`;
      }
    } catch (dbError) {
      dbRecordError = String(dbError?.message ?? dbError);
      console.error(`[db] 回复记录写入失败（有重复回复风险，必须处理）: ${dbRecordError}`);
    }

    await emitResult(
      {
        fetchedAt: new Date().toISOString(),
        mode: "reply_comments",
        pageUrl: options.pageUrl || DEFAULT_COMMENT_PAGE_URL,
        selectedWork: selectedWorkOutput,
        replyCommentsFile: options.planFile,
        replyDryRun: Boolean(options.dryRun),
        replyLimit,
        dbRecordError,
        ...replySummary
      },
      outputPath
    );

    if (keepBrowserOpenAfterRun) {
      await promptForEnter("流程已完成，检查浏览器现场后按 Enter 关闭浏览器");
    }
  } finally {
    await context.close();
  }
}
