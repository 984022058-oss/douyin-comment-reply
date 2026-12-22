import {
  getEffectiveTimeout,
  logReplyFilterDebug,
  normalizeText,
  normalizeUsername,
  summarizeCommentsForLog
} from "./common.mjs";
import {
  advanceCommentScroll,
  applyUnrepliedCommentsFilter,
  captureCommentListFingerprint,
  getCommentTerminalIndicator,
  markCommentScrollContainer,
  resetCommentScrollToTop,
  switchToAllCommentsFilter,
  tryAdvancePagination,
  waitForCommentListChange,
  waitForCommentsArea
} from "./comment-ops.mjs";
import { extractCommentSnapshot } from "./comment-snapshot.mjs";

/** 与平台常见限制一致：按 Unicode 码点计数字符（汉字、标点、字母、空格各计 1），超出则截断 */
const MAX_REPLY_MESSAGE_CHARS = 400;

function truncateReplyMessage(text) {
  const s = text == null ? "" : String(text);
  const codePoints = [...s];
  if (codePoints.length <= MAX_REPLY_MESSAGE_CHARS) {
    return { text: s, truncated: false };
  }
  return {
    text: codePoints.slice(0, MAX_REPLY_MESSAGE_CHARS).join(""),
    truncated: true
  };
}

function buildVisibleUsernameCounts(snapshot, processedSignatures) {
  const counts = new Map();

  for (const comment of snapshot) {
    if (!comment?.signature || processedSignatures.has(comment.signature)) {
      continue;
    }

    const username = normalizeUsername(comment.username).toLowerCase();
    if (!username) {
      continue;
    }

    counts.set(username, (counts.get(username) || 0) + 1);
  }

  return counts;
}

function countRemainingPlansForUsername(replyPlans, processedPlanIds, username) {
  let count = 0;

  for (const plan of replyPlans) {
    if (processedPlanIds.has(plan.id)) {
      continue;
    }

    if (normalizeUsername(plan.username).toLowerCase() !== username) {
      continue;
    }

    count += 1;
  }

  return count;
}

function commentTextsMatch(left, right) {
  const normalizedLeft = normalizeText(left);
  const normalizedRight = normalizeText(right);

  if (!normalizedLeft || !normalizedRight) {
    return false;
  }

  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.includes(normalizedRight) ||
    normalizedRight.includes(normalizedLeft)
  );
}

function matchReplyPlan(comment, replyPlans, processedPlanIds, visibleUsernameCounts) {
  if (!Array.isArray(replyPlans) || replyPlans.length === 0) {
    return null;
  }

  const commentUsername = normalizeUsername(comment.username).toLowerCase();
  const remainingPlanCount = countRemainingPlansForUsername(
    replyPlans,
    processedPlanIds,
    commentUsername
  );
  const visibleCommentCount = visibleUsernameCounts.get(commentUsername) || 0;

  for (const plan of replyPlans) {
    if (processedPlanIds.has(plan.id)) {
      continue;
    }

    if (!plan.username) {
      continue;
    }

    if (normalizeUsername(plan.username).toLowerCase() !== commentUsername) {
      continue;
    }

    // 安全约束：plan 有正文时必须校验正文匹配，绝不按用户名盲发。
    // 否则同用户多条评论时（目标评论未渲染、另一条可见），会把文案发到错误评论，
    // 且 plan 被标记 processed 后目标评论永久漏回复。username_only 仅用于 plan 本身无正文的兜底。
    const planHasText = Boolean(normalizeText(plan.commentText));
    if (planHasText && !commentTextsMatch(plan.commentText, comment.commentText)) {
      continue;
    }

    return {
      plan,
      matchMode: planHasText ? "username_comment" : "username_only",
      remainingPlanCount,
      visibleCommentCount
    };
  }

  return null;
}

function getNextReplyTarget(snapshot, options, processedSignatures, processedPlanIds) {
  if (!Array.isArray(options.replyPlans) || options.replyPlans.length === 0) {
    return null;
  }

  const visibleUsernameCounts = buildVisibleUsernameCounts(snapshot, processedSignatures);

  for (const comment of snapshot) {
    if (!comment.signature || processedSignatures.has(comment.signature)) {
      continue;
    }

    const matchedPlan = matchReplyPlan(
      comment,
      options.replyPlans,
      processedPlanIds,
      visibleUsernameCounts
    );
    if (!matchedPlan) {
      continue;
    }

    return {
      comment,
      plan: matchedPlan.plan,
      replyMessage: matchedPlan.plan.replyMessage,
      matchMode: matchedPlan.matchMode,
      remainingPlanCount: matchedPlan.remainingPlanCount,
      visibleCommentCount: matchedPlan.visibleCommentCount
    };
  }

  return null;
}

async function inspectCommentActions(commentLocator) {
  return commentLocator.evaluate((root) => {
    const normalize = (value = "") => value.replace(/\s+/g, " ").trim();

    for (const marked of root.querySelectorAll("[data-codex-toggle-action]")) {
      marked.removeAttribute("data-codex-toggle-action");
    }

    for (const marked of root.querySelectorAll("[data-codex-reply-action]")) {
      marked.removeAttribute("data-codex-reply-action");
    }

    const candidates = Array.from(root.querySelectorAll("button, div, span"));
    const toggleCandidate = candidates.find((node) => {
      const text = normalize(node.textContent || "");
      return (text.includes("条回复") || text === "收起") && text.length <= 20;
    });
    const replyCandidate = candidates.find((node) => normalize(node.textContent || "") === "回复");
    const editableValues = Array.from(root.querySelectorAll('[contenteditable="true"]'))
      .map((node) => normalize(node.textContent || ""))
      .filter(Boolean)
      .slice(0, 2);
    const rootText = normalize(root.innerText || "");

    if (toggleCandidate instanceof HTMLElement) {
      toggleCandidate.setAttribute("data-codex-toggle-action", "true");
    }

    if (replyCandidate instanceof HTMLElement) {
      replyCandidate.setAttribute("data-codex-reply-action", "true");
    }

    return {
      hasToggle: toggleCandidate instanceof HTMLElement,
      toggleText: normalize(toggleCandidate?.textContent || ""),
      hasReplyButton: replyCandidate instanceof HTMLElement,
      openInputCount: root.querySelectorAll('[contenteditable="true"]').length,
      editableValues,
      textPreview: rootText.slice(0, 240)
    };
  });
}

async function waitForReplySendReady(page, commentLocator, timeoutMs, options = null) {
  const effectiveTimeoutMs = getEffectiveTimeout(options, timeoutMs);
  const startedAt = Date.now();

  while (Date.now() - startedAt < effectiveTimeoutMs) {
    const ready = await commentLocator.evaluate((root) => {
      const normalize = (value = "") => value.replace(/\s+/g, " ").trim();
      const sendCandidate = Array.from(root.querySelectorAll("button, div, span")).find(
        (node) => normalize(node.textContent || "") === "发送"
      );

      if (!(sendCandidate instanceof HTMLElement)) {
        return false;
      }

      const style = window.getComputedStyle(sendCandidate);
      const isButton = sendCandidate instanceof HTMLButtonElement;
      const disabled =
        (isButton && sendCandidate.disabled) ||
        sendCandidate.getAttribute("disabled") !== null ||
        sendCandidate.getAttribute("aria-disabled") === "true";

      return !disabled && style.pointerEvents !== "none" && style.visibility !== "hidden";
    });

    if (ready) {
      return;
    }

    await page.waitForTimeout(120);
  }

  throw new Error(`Timed out waiting for the send button after ${effectiveTimeoutMs}ms.`);
}

function isResolvedReplyStatus(status) {
  return status === "replied" || status === "dry_run_typed";
}

async function safeReplyToComment(page, commentLocator, comment, options) {
  const { text: replyText, truncated: replyMessageTruncated } = truncateReplyMessage(
    options.replyMessage ?? ""
  );
  if (replyMessageTruncated) {
    logReplyFilterDebug("reply message truncated to max length", {
      maxChars: MAX_REPLY_MESSAGE_CHARS,
      originalCodePointCount: [...String(options.replyMessage ?? "")].length
    });
  }

  const result = {
    username: comment.username,
    commentText: comment.commentText,
    publishText: comment.publishText,
    status: "pending",
    appliedReplyMessage: replyText,
    replyMessageTruncated
  };
  let stage = "start";

  try {
    logReplyFilterDebug("processing reply target", {
      username: comment.username,
      commentText: comment.commentText,
      publishText: comment.publishText
    });

    let actionState = await inspectCommentActions(commentLocator);
    logReplyFilterDebug("initial comment action state", {
      username: comment.username,
      commentText: comment.commentText,
      actionState
    });

    if (actionState.hasToggle && actionState.toggleText.includes("条回复")) {
      stage = "expand_replies";
      const toggleButton = commentLocator.locator('[data-codex-toggle-action="true"]').first();
      await toggleButton.click();
      await page.waitForTimeout(Math.min(1000, options.replySettleMs));
      actionState = await inspectCommentActions(commentLocator);
      logReplyFilterDebug("action state after expanding replies", {
        username: comment.username,
        commentText: comment.commentText,
        actionState
      });
    }

    if (!actionState.hasReplyButton) {
      return {
        ...result,
        status: "skipped_no_reply_button"
      };
    }

    const replyButton = commentLocator.locator('[data-codex-reply-action="true"]').first();
    stage = "click_reply_button";

    // 记录点击前页面上所有 contenteditable div 的数量，用于后续"新出现"检测
    const editableCountBefore = await page.evaluate(() =>
      document.querySelectorAll('[contenteditable="true"]').length
    );
    logReplyFilterDebug("editable count before reply click", {
      username: comment.username,
      editableCountBefore
    });

    await replyButton.click();

    stage = "wait_input_box";
    const replyTimeout = getEffectiveTimeout(options, options.replyTimeoutMs);

    // 策略 1：先在 commentLocator 作用域内搜索（兼容旧行为）
    let inputBoxLocator = commentLocator.locator('div[contenteditable="true"]').last();
    let foundInBlock = await inputBoxLocator.isVisible({ timeout: 2000 }).catch(() => false);

    if (!foundInBlock) {
      // 策略 2：在页面级别搜索新出现的 contenteditable div
      logReplyFilterDebug("reply input not found in comment block, searching page level", {
        username: comment.username
      });

      // 等待新元素出现
      await page.waitForTimeout(600);

      const editableCountAfter = await page.evaluate(() =>
        document.querySelectorAll('[contenteditable="true"]').length
      );
      logReplyFilterDebug("editable count after reply click", {
        username: comment.username,
        editableCountAfter
      });

      if (editableCountAfter > editableCountBefore) {
        // 新出现了 contenteditable div，用"最后出现"策略
        inputBoxLocator = page.locator('div[contenteditable="true"]').last();
        logReplyFilterDebug("using page-level last contenteditable (new element detected)", {
          username: comment.username
        });
      } else {
        // 数量没变，可能回复输入框替换了已有的元素
        // 尝试找到不在 comment block 内的 contenteditable
        const outsideBlockEditables = await page.evaluate(() => {
          const normalize = (v = "") => v.replace(/\s+/g, " ").trim();
          return Array.from(document.querySelectorAll('[contenteditable="true"]'))
            .filter(el => {
              // 找到不在任何 comment block 内的 contenteditable
              let cur = el;
              while (cur && cur !== document.body) {
                if (cur.hasAttribute && cur.hasAttribute("data-codex-comment-block")) {
                  return false;
                }
                cur = cur.parentElement;
              }
              return true;
            })
            .map(el => ({
              tag: el.tagName,
              text: normalize(el.textContent || "").slice(0, 30),
              top: Math.round(el.getBoundingClientRect().top)
            }));
        });
        logReplyFilterDebug("contenteditable divs outside comment blocks", {
          username: comment.username,
          outsideBlockEditables
        });

        if (outsideBlockEditables.length > 0) {
          // 使用页面级最后一个 contenteditable（通常是回复输入框）
          inputBoxLocator = page.locator('div[contenteditable="true"]').last();
          logReplyFilterDebug("using page-level last contenteditable (outside block)", {
            username: comment.username
          });
        } else {
          // 所有 contenteditable 都在 block 内，用 page 级搜索兜底
          inputBoxLocator = page.locator('div[contenteditable="true"]').last();
          logReplyFilterDebug("using page-level last contenteditable (fallback)", {
            username: comment.username
          });
        }
      }
    } else {
      logReplyFilterDebug("reply input found in comment block", {
        username: comment.username
      });
    }

    await inputBoxLocator.waitFor({
      state: "visible",
      timeout: replyTimeout
    });

    stage = "type_reply";
    await inputBoxLocator.click();
    await inputBoxLocator.type(replyText, {
      delay: options.replyTypeDelayMs
    });

    if (options.replyDryRun) {
      stage = "settle_after_type";
      await page.waitForTimeout(Math.min(500, options.replySettleMs));
      logReplyFilterDebug("dry-run typed reply message", {
        username: comment.username,
        commentText: comment.commentText
      });

      return {
        ...result,
        status: "dry_run_typed"
      };
    }

    stage = "wait_send_button";

    // 策略 1：在 commentLocator 作用域内等待发送按钮就绪
    let sendReadyInBlock = false;
    try {
      await waitForReplySendReady(page, commentLocator, Math.min(2000, options.replyTimeoutMs), options);
      sendReadyInBlock = true;
    } catch {
      // 策略 2：在页面级别等待发送按钮就绪
      logReplyFilterDebug("send button not ready in comment block, trying page level", {
        username: comment.username
      });
      await waitForReplySendReady(page, page.locator("body"), options.replyTimeoutMs, options);
    }

    // 发送按钮定位（关键修复）：
    // 页面同时存在「作者评论输入框」和「回复输入框」，各带一个「发送」按钮。
    // 若用 page.getByText("发送").first() 会选到作者评论框的发送按钮 → 回复发不出去或发成作者评论。
    // 正确做法：在「回复输入框的父容器」内找发送按钮（reply-content-* 容器 / 评论块内）。
    let sendButton = null;
    const replyInputEl = await inputBoxLocator.evaluate((el) => {
      // 向上找回复容器：优先 reply-content-* / wrap 容器，最多 4 层
      let cur = el;
      for (let k = 0; k < 4 && cur; k++) {
        const cls = (cur.className || "").toString();
        if (cls.includes("reply-content") || cls.includes("wrap-") || cls.includes("footer-")) {
          return { selector: null, matchedClass: cls.slice(0, 60) };
        }
        cur = cur.parentElement;
      }
      return null;
    }).catch(() => null);

    // 尝试在输入框附近容器内找发送按钮
    if (replyInputEl?.matchedClass) {
      const containerSelector = inputBoxLocator.evaluate(() => null).catch(() => null);
      sendButton = await inputBoxLocator
        .locator("xpath=ancestor::div[contains(@class,'reply-content') or contains(@class,'wrap-')][1]//*[normalize-space(text())='发送']")
        .first()
        .isVisible({ timeout: 1500 })
        .catch(() => false)
        .then((visible) => {
          if (visible) {
            return inputBoxLocator
              .locator("xpath=ancestor::div[contains(@class,'reply-content') or contains(@class,'wrap-')][1]//*[normalize-space(text())='发送']")
              .first();
          }
          return null;
        });
      if (sendButton) {
        logReplyFilterDebug("send button located inside reply container", {
          username: comment.username,
          containerClass: replyInputEl.matchedClass
        });
      }
    }

    // 兜底 1：评论块内找发送按钮
    if (!sendButton) {
      const inBlockSend = commentLocator.getByText("发送", { exact: true }).first();
      const inBlockVisible = await inBlockSend.isVisible({ timeout: 1000 }).catch(() => false);
      if (inBlockVisible) {
        sendButton = inBlockSend;
        logReplyFilterDebug("send button located inside comment block", {
          username: comment.username
        });
      }
    }

    // 兜底 2：页面级别——遍历所有「发送」元素，取「可点击且不在作者评论容器内」的最后一个
    if (!sendButton) {
      logReplyFilterDebug("send button not found in reply container, scanning page level", {
        username: comment.username
      });
      const pageSends = page.getByText("发送", { exact: true });
      const sendCount = await pageSends.count();
      for (let i = sendCount - 1; i >= 0; i--) {
        const candidate = pageSends.nth(i);
        // 排除作者评论容器（content- 前缀）内的发送按钮
        const inAuthorContainer = await candidate
          .evaluate((el) => {
            let cur = el;
            for (let k = 0; k < 5 && cur; k++) {
              const cls = (cur.className || "").toString();
              if (cls.includes("reply-content") || cls.includes("wrap-NeUN4f")) return false;
              cur = cur.parentElement;
            }
            return true;
          })
          .catch(() => true);
        if (inAuthorContainer) continue;
        const clickable = await candidate
          .click({ timeout: 1000, trial: true })
          .then(() => true)
          .catch(() => false);
        if (clickable) {
          sendButton = candidate;
          logReplyFilterDebug("send button located via page-level scan (reply container)", {
            username: comment.username,
            index: i
          });
          break;
        }
      }
    }

    // 最终兜底：页面第一个可点击的发送按钮
    if (!sendButton) {
      const pageSends = page.getByText("发送", { exact: true });
      const sendCount = await pageSends.count();
      for (let i = 0; i < sendCount; i++) {
        const clickable = await pageSends
          .nth(i)
          .click({ timeout: 800, trial: true })
          .then(() => true)
          .catch(() => false);
        if (clickable) {
          sendButton = pageSends.nth(i);
          logReplyFilterDebug("send button located via fallback clickable scan", {
            username: comment.username,
            index: i
          });
          break;
        }
      }
    }

    if (!sendButton) {
      throw new Error("找不到可用的发送按钮（回复容器与页面级均未定位）");
    }

    // 发送前基线：记录该评论块内已有的回复线程标记，发送后只认「新增」。
    // 绝不能扫父容器或页面级文本——同列表其它评论的「N条回复」、常驻的
    // 「已回复」筛选 Tab 都会让证据恒真，把点击即计成功的老 bug 放回来。
    const beforeReplyEvidence = await commentLocator.evaluate((root) => {
      const text = (root?.innerText || "").replace(/\s+/g, " ");
      const m = text.match(/查看\s*(\d+)\s*条回复/);
      return {
        count: m ? Number(m[1]) : 0,
        hasThread: /查看\s*\d+\s*条回复|收起/.test(text)
      };
    }).catch(() => null); // 基线不可得时保守不确认，避免把别的评论块误当成功

    stage = "click_send_button";
    await sendButton.click();

    // ===== 发送结果验证（关键）=====
    // 此前实现是「点击发送即计成功」，但抖音端可能因风控/按钮未生效导致回复实际未发出，
    // DB 却把 reply_count 递增 → 评论被永久标记已回复、从此被跳过（用户看到「有评论没回复但日志说无未回复」）。
    //
    // 注意：不能用「评论是否仍在未回复列表」作为失败信号——抖音的评论列表在发送后**不会实时刷新**，
    // 已回复的评论可能仍短暂显示在未回复列表中（实测 19 分钟后刷新才消失）。若以此判失败，
    // 会把成功回复误判为 error（不递增计数）→ 下一轮重复回复同一评论（重复骚扰用户）。
    //
    // 正确信号：检查该评论块内是否出现「回复数增加」的证据（如「查看N条回复」/「收起」等回复线程标记）。
    // 若出现 → 回复已发出（成功）；若始终没有 → 发送失败。
    stage = "verify_send_result";
    const hasReplyThreadEvidence = async () => {
      // 基线读取失败、或发送后 locator 已错位到别的评论块时，一律保守不确认，
      // 绝不把「别的评论已有的回复线程」当成本次发送成功。
      const needle = String(comment.commentText || "").replace(/\s+/g, " ").slice(0, 20);
      if (!beforeReplyEvidence) return false;
      return commentLocator.evaluate((root, arg) => {
        const text = (root?.innerText || "").replace(/\s+/g, " ");
        if (arg.needle && !text.includes(arg.needle)) return false; // 不是目标评论块
        const m = text.match(/查看\s*(\d+)\s*条回复/);
        const nowCount = m ? Number(m[1]) : 0;
        if (nowCount > arg.before.count) return true; // 回复数较发送前增加
        if (!arg.before.hasThread && /查看\s*\d+\s*条回复|收起/.test(text)) return true;
        return false;
      }, { before: beforeReplyEvidence, needle }).catch(() => false);
    };

    // 发送后等待列表/DOM 更新，最多验证 5 次（每次 1.5s），降低首轮渲染延迟导致的误判
    let replyConfirmed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      await page.waitForTimeout(1500);
      replyConfirmed = await hasReplyThreadEvidence().catch(() => false);
      if (replyConfirmed) break;
    }

    if (!replyConfirmed) {
      // 再次确认：若评论已从列表消失（列表最终刷新了），也算成功
      const snapshot = await extractCommentSnapshot(page);
      const stillPresent = snapshot.some(
        (c) =>
          (c.signature && c.signature === comment.signature) ||
          (normalizeUsername(c.username) === normalizeUsername(comment.username) &&
            commentTextsMatch(c.commentText, comment.commentText))
      );
      if (!stillPresent) {
        replyConfirmed = true;
        logReplyFilterDebug("reply verified: comment removed from unreplied list (list refreshed)", {
          username: comment.username,
          commentText: comment.commentText
        });
      }
    }

    if (!replyConfirmed) {
      logReplyFilterDebug("reply send verification FAILED: no reply thread evidence (unconfirmed)", {
        username: comment.username,
        commentText: comment.commentText,
        hint: "发送可能被风控拦截或按钮未生效，未标记为已回复"
      });
      return {
        ...result,
        status: "error",
        errorStage: stage,
        // 不把「评论仍在列表」当失败理由：抖音列表发送后不实时刷新，已回复评论仍会
        // 短暂留在未回复列表。此处仅表示「未取得回复线程证据」，不递增 reply_count；
        // 下一轮若页面出现回复线程，对账按 hasThread 优先跳过，不会重复发送。
        error: "发送后未检测到回复线程证据，回复是否生效待确认（本轮不标记已回复，下轮按页面回复线程对账）",
        needsConfirmation: true
      };
    }

    logReplyFilterDebug("reply send verified: reply thread evidence detected", {
      username: comment.username,
      commentText: comment.commentText
    });
    return {
      ...result,
      status: "replied"
    };
  } catch (error) {
    logReplyFilterDebug("reply failed", {
      username: comment.username,
      commentText: comment.commentText,
      stage,
      error: error instanceof Error ? error.message : String(error)
    });
    return {
      ...result,
      status: "error",
      errorStage: stage,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function aggressivelyAdvanceCommentScroll(
  page,
  scrollContainer,
  options,
  processedSignatures,
  processedPlanIds
) {
  const attempts = [];
  let previousFingerprint = await captureCommentListFingerprint(page);
  let latestSnapshot = [];
  let foundUnprocessed = false;

  for (let index = 0; index < 10; index += 1) {
    const state = await advanceCommentScroll(page, scrollContainer, {
      distanceMultiplier: 2.2,
      minDistancePx: 2200,
      wheelDeltaY: 2600,
      pageDistanceMultiplier: 1.8,
      pageMinDistancePx: 1800
    });
    const listChangeWait = waitForCommentListChange(page, previousFingerprint, 1000);
    await page.waitForTimeout(1000);
    const listChanged = await listChangeWait;
    attempts.push({
      ...state,
      listChanged
    });

    latestSnapshot = await extractCommentSnapshot(page);
    foundUnprocessed = Boolean(
      getNextReplyTarget(latestSnapshot, options, processedSignatures, processedPlanIds)
    );
    previousFingerprint = await captureCommentListFingerprint(page);

    if (foundUnprocessed) {
      break;
    }
  }

  const fallbackState = {
    before: 0,
    after: 0,
    maxScrollTop: 0,
    strategy: "none",
    listChanged: false
  };
  const lastAttempt = attempts[attempts.length - 1] ?? fallbackState;
  const trailingAttempts = attempts.slice(-2);

  return {
    ...lastAttempt,
    attempts: attempts.length,
    anyMovement: attempts.some((attempt) => attempt.after > attempt.before),
    anyListChange: attempts.some((attempt) => attempt.listChanged),
    foundUnprocessed,
    latestSnapshot,
    reachedBottom:
      attempts.length > 0 &&
      lastAttempt.after >= lastAttempt.maxScrollTop &&
      trailingAttempts.every(
        (attempt) => attempt.after >= attempt.maxScrollTop || attempt.after === attempt.before
      )
  };
}

/**
 * Try to advance to the next page of comments, switching filters if needed.
 * When "未回复" shows empty, pagination controls may be hidden.
 * Fall back to switching to "全部评论", paginating, then switching back.
 */
async function tryAdvancePageForReply(page, options, remainingCount) {
  // First try direct pagination (pagination might be visible even with empty list)
  let result = await tryAdvancePagination(page, options);
  if (result.advanced && result.pageChanged) {
    logReplyFilterDebug("direct pagination succeeded", result.details);
    return true;
  }

  if (remainingCount <= 0) return false;

  // Switch to "全部评论" to expose pagination controls
  logReplyFilterDebug("switching to all-comments filter for pagination");
  await switchToAllCommentsFilter(page, options).catch(() => {});

  // Wait for the comment list to reload with all comments
  await page.waitForTimeout(1000);

  // Try pagination again
  result = await tryAdvancePagination(page, options);
  logReplyFilterDebug("pagination attempt from all-comments view", result.details);

  if (result.advanced && result.pageChanged) {
    // Successfully moved to next page. Switch back to the active filter.
    logReplyFilterDebug("pagination succeeded, switching back to active filter");
    await restoreReplyFilter(page, options).catch(() => {});
    await page.waitForTimeout(500);
    return true;
  }

  // If pagination still failed, switch back to the active filter anyway
  await restoreReplyFilter(page, options).catch(() => {});
  await page.waitForTimeout(500);
  return false;
}

/**
 * Restore the filter that was active before pagination.
 * In all-comments fallback mode we must NOT switch back to "未回复" (it renders empty
 * and would break subsequent comment lookup).
 */
async function restoreReplyFilter(page, options) {
  if (options?.allCommentsMode === true) {
    return switchToAllCommentsFilter(page, options);
  }
  return applyUnrepliedCommentsFilter(page, options);
}

export async function replyToComments(page, options) {
  await applyUnrepliedCommentsFilter(page, options).catch(() => {});

  // 抖音「未回复」筛选偶发返回「暂无符合条件的评论」，但作品实际仍有未回复评论。
  // 若此时不切换，下面的定位会一条都找不到（表现为「成功 0 / 计划 N」）。
  // 检测为空后回退到「全部评论」，靠上游已算好的待回复名单（DB 去重 + 回复线程对账）定位，
  // 不会误伤已回复的评论。
  await waitForCommentsArea(page, options);

  // （检测必须放在 waitForCommentsArea 之后：列表渲染完成才能看到空状态）
  const unrepliedListEmpty = await page
    .getByText("暂无符合条件的评论", { exact: false })
    .first()
    .waitFor({ state: "visible", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  if (unrepliedListEmpty) {
    console.log("[comment] 回复阶段「未回复」列表为空，切换到「全部评论」定位待回复评论");
    await switchToAllCommentsFilter(page, options).catch(() => {});
    await page.waitForTimeout(1500);
    await waitForCommentsArea(page, options).catch(() => {});
    options.allCommentsMode = true;
  }

  const scrollContainer = await markCommentScrollContainer(page);
  await resetCommentScrollToTop(page, scrollContainer);
  const timeoutMs = getEffectiveTimeout(options, options.timeoutMs);
  const startedAt = Date.now();
  const processedSignatures = new Set();
  const processedPlanIds = new Set();
  // 失败重试上限：同一评论反复失败（如页面结构异常）达到上限后标记为放弃，
  // 避免无限重试占用整个轮询预算、饿死其他待回复评论
  const failedSignatureCounts = new Map();
  const MAX_SIGNATURE_FAILURES = 3;
  const results = [];
  let repliedCount = 0;
  let actedCount = 0;
  let lastProgressAt = startedAt;
  let loggedNoMatchSnapshot = false;
  let stalledScrollAttempts = 0;
  let bottomSearchBursts = 0;
  let paginationAttempts = 0;
  const MAX_PAGINATION_ATTEMPTS = 10;
  let exitReason = "";
  let exitDetails = null;

  while (Date.now() - startedAt < timeoutMs) {
    if (Array.isArray(options.replyPlans) && processedPlanIds.size >= options.replyPlans.length) {
      exitReason = "all_reply_plans_resolved";
      exitDetails = {
        processedPlanCount: processedPlanIds.size
      };
      logReplyFilterDebug("reply flow completed: all reply plans resolved");
      break;
    }

    const snapshot = await extractCommentSnapshot(page);
    const nextTarget = getNextReplyTarget(snapshot, options, processedSignatures, processedPlanIds);

    if (nextTarget) {
      const {
        comment: nextComment,
        plan,
        replyMessage,
        matchMode,
        remainingPlanCount,
        visibleCommentCount
      } = nextTarget;
      logReplyFilterDebug("matched reply target", {
        username: nextComment.username,
        commentText: nextComment.commentText,
        publishText: nextComment.publishText,
        replyPlanId: plan?.id ?? null,
        matchMode,
        remainingPlanCount,
        visibleCommentCount
      });

      const commentLocator = page
        .locator(`[data-codex-comment-block="${nextComment.domIndex}"]`)
        .first();
      const replyResult = await safeReplyToComment(page, commentLocator, nextComment, {
        ...options,
        replyMessage
      });

      results.push({
        ...replyResult,
        replyPlanId: plan?.id ?? null,
        requestedReplyMessage: replyMessage
      });
      if (isResolvedReplyStatus(replyResult.status)) {
        processedSignatures.add(nextComment.signature);
        if (plan) {
          processedPlanIds.add(plan.id);
        }
        actedCount += 1;
        lastProgressAt = Date.now();
        loggedNoMatchSnapshot = false;
        stalledScrollAttempts = 0;
        bottomSearchBursts = 0;
      } else {
        // 失败重试计数：同一评论连续失败达上限后放弃（加入 processed 视为已处理但失败）
        const failures = (failedSignatureCounts.get(nextComment.signature) || 0) + 1;
        failedSignatureCounts.set(nextComment.signature, failures);
        if (failures >= MAX_SIGNATURE_FAILURES) {
          processedSignatures.add(nextComment.signature);
          if (plan) {
            processedPlanIds.add(plan.id);
          }
          logReplyFilterDebug("reply target abandoned after repeated failures", {
            username: nextComment.username,
            commentText: nextComment.commentText,
            failures,
            lastStatus: replyResult.status
          });
        }
        // 失败也计入 acted，避免单条坏评论卡死整轮（失败不算 replied）
        actedCount += 1;
        lastProgressAt = Date.now();
        loggedNoMatchSnapshot = false;
        stalledScrollAttempts = 0;
        bottomSearchBursts = 0;
      }

      if (replyResult.status === "replied") {
        repliedCount += 1;
      }

      if (actedCount >= options.replyLimit) {
        exitReason = options.replyDryRun ? "dry_run_limit_reached" : "reply_limit_reached";
        exitDetails = {
          replyLimit: options.replyLimit,
          actedCount,
          repliedCount
        };
        logReplyFilterDebug("reply flow completed: reached action limit", {
          replyLimit: options.replyLimit,
          actedCount,
          repliedCount
        });
        break;
      }

      continue;
    }

    if (!loggedNoMatchSnapshot) {
      const remainingPlans = options.replyPlans
        .filter((plan) => !processedPlanIds.has(plan.id))
        .slice(0, 5)
        .map((plan) => ({
          id: plan.id,
          username: plan.username,
          commentText: plan.commentText,
          publishText: plan.publishText,
          replyMessage: plan.replyMessage
        }));
      logReplyFilterDebug("no visible comment matched current reply plans", {
        visibleComments: summarizeCommentsForLog(snapshot, 5),
        remainingPlans
      });
      loggedNoMatchSnapshot = true;
    }

    const terminalIndicator = await getCommentTerminalIndicator(page);
    if (terminalIndicator) {
      const remainingCount = Array.isArray(options.replyPlans)
        ? options.replyPlans.filter((plan) => !processedPlanIds.has(plan.id)).length
        : 0;

      // Try pagination for both "no more comments" and "no matching comments"
      const shouldTryPagination =
        (terminalIndicator.kind === "no_more_comments_indicator" ||
         terminalIndicator.kind === "no_matching_comments_indicator") &&
        remainingCount > 0 &&
        paginationAttempts < MAX_PAGINATION_ATTEMPTS;

      if (shouldTryPagination) {
        const advanced = await tryAdvancePageForReply(page, options, remainingCount);
        logReplyFilterDebug("attempted pagination on terminal indicator", {
          kind: terminalIndicator.kind,
          paginationAttempt: paginationAttempts + 1,
          remainingCount,
          advanced
        });
        if (advanced) {
          paginationAttempts += 1;
          lastProgressAt = Date.now();
          loggedNoMatchSnapshot = false;
          stalledScrollAttempts = 0;
          bottomSearchBursts = 0;
          continue;
        }
        paginationAttempts += 1;
      }

      exitReason = terminalIndicator.kind;
      exitDetails = {
        terminalIndicator,
        remainingPlanCount: remainingCount,
        paginationAttempts
      };
      logReplyFilterDebug("reply flow completed: reached terminal indicator", exitDetails);
      break;
    }

    const scrollState = await aggressivelyAdvanceCommentScroll(
      page,
      scrollContainer,
      options,
      processedSignatures,
      processedPlanIds
    );
    logReplyFilterDebug("aggressive downward scan after missing reply target", {
      attempts: scrollState.attempts,
      strategy: scrollState.strategy,
      anyMovement: scrollState.anyMovement,
      anyListChange: scrollState.anyListChange,
      foundUnprocessed: scrollState.foundUnprocessed,
      reachedBottom: scrollState.reachedBottom
    });

    const nextSnapshot = Array.isArray(scrollState.latestSnapshot)
      ? scrollState.latestSnapshot
      : [];
    const hasUnprocessed = scrollState.foundUnprocessed;
    const hasVisibleComments = nextSnapshot.length > 0;
    const scrollMoved = scrollState.anyMovement;
    const reachedBottom = scrollState.reachedBottom;

    const terminalIndicatorAfterScroll = await getCommentTerminalIndicator(page);
    if (!hasUnprocessed && terminalIndicatorAfterScroll) {
      const remainingCount = Array.isArray(options.replyPlans)
        ? options.replyPlans.filter((plan) => !processedPlanIds.has(plan.id)).length
        : 0;

      // Try pagination for both kinds of terminal indicators
      const shouldTryPagination =
        (terminalIndicatorAfterScroll.kind === "no_more_comments_indicator" ||
         terminalIndicatorAfterScroll.kind === "no_matching_comments_indicator") &&
        remainingCount > 0 &&
        paginationAttempts < MAX_PAGINATION_ATTEMPTS;

      if (shouldTryPagination) {
        const advanced = await tryAdvancePageForReply(page, options, remainingCount);
        logReplyFilterDebug("attempted pagination after scroll", {
          kind: terminalIndicatorAfterScroll.kind,
          paginationAttempt: paginationAttempts + 1,
          remainingCount,
          advanced
        });
        if (advanced) {
          paginationAttempts += 1;
          lastProgressAt = Date.now();
          loggedNoMatchSnapshot = false;
          stalledScrollAttempts = 0;
          bottomSearchBursts = 0;
          continue;
        }
        paginationAttempts += 1;
      }

      exitReason = terminalIndicatorAfterScroll.kind;
      exitDetails = {
        terminalIndicator: terminalIndicatorAfterScroll,
        remainingPlanCount: remainingCount,
        scrollMoved,
        anyListChange: scrollState.anyListChange,
        paginationAttempts
      };
      logReplyFilterDebug(
        "reply flow completed: reached terminal indicator after scrolling",
        exitDetails
      );
      break;
    }

    if (hasUnprocessed) {
      lastProgressAt = Date.now();
      loggedNoMatchSnapshot = false;
      stalledScrollAttempts = 0;
      bottomSearchBursts = 0;
      continue;
    }

    if (scrollMoved || scrollState.anyListChange) {
      stalledScrollAttempts = 0;
    } else {
      stalledScrollAttempts += 1;
    }

    if (reachedBottom) {
      bottomSearchBursts += 1;
    } else {
      bottomSearchBursts = 0;
    }

    if (!hasVisibleComments && !scrollMoved && !scrollState.anyListChange) {
      exitReason = "no_comments_visible_after_scroll";
      exitDetails = {
        hasVisibleComments,
        scrollMoved,
        anyListChange: scrollState.anyListChange
      };
      logReplyFilterDebug("reply flow completed: no comments visible after scroll");
      break;
    }

    if (reachedBottom && !hasUnprocessed && bottomSearchBursts >= 2) {
      // Before giving up, try pagination if there are remaining plans
      const remainingCount = Array.isArray(options.replyPlans)
        ? options.replyPlans.filter((plan) => !processedPlanIds.has(plan.id)).length
        : 0;

      if (remainingCount > 0 && paginationAttempts < MAX_PAGINATION_ATTEMPTS) {
        const advanced = await tryAdvancePageForReply(page, options, remainingCount);
        logReplyFilterDebug("attempted pagination at bottom-search exit point", {
          paginationAttempt: paginationAttempts + 1,
          remainingCount,
          advanced
        });
        if (advanced) {
          paginationAttempts += 1;
          lastProgressAt = Date.now();
          loggedNoMatchSnapshot = false;
          stalledScrollAttempts = 0;
          bottomSearchBursts = 0;
          continue;
        }
        paginationAttempts += 1;
      }

      exitReason = "reached_bottom_repeatedly_without_match";
      exitDetails = {
        bottomSearchBursts,
        paginationAttempts
      };
      logReplyFilterDebug(
        "reply flow completed: reached bottom repeatedly with no matching plans",
        {
          bottomSearchBursts,
          paginationAttempts
        }
      );
      break;
    }

    if (stalledScrollAttempts >= 8) {
      exitReason = "stalled_scroll_attempts";
      exitDetails = {
        stalledScrollAttempts
      };
      logReplyFilterDebug("reply flow stopped after repeated stalled scroll attempts", {
        stalledScrollAttempts
      });
      break;
    }

    if (Date.now() - lastProgressAt >= options.idleMs * 2 && stalledScrollAttempts >= 4) {
      exitReason = "idle_window_without_new_matches";
      exitDetails = {
        idleMs: options.idleMs * 2,
        stalledScrollAttempts
      };
      logReplyFilterDebug("reply flow stopped after idle window without new matches", {
        stalledScrollAttempts
      });
      break;
    }
  }

  if (!exitReason) {
    exitReason =
      Date.now() - startedAt >= timeoutMs ? "reply_flow_total_timeout" : "reply_flow_finished";
    exitDetails = {
      timeoutMs,
      elapsedMs: Date.now() - startedAt
    };
  }

  const skippedCount = results.filter((item) => item.status.startsWith("skipped_")).length;
  const dryRunCount = results.filter((item) => item.status === "dry_run_typed").length;
  const errorCount = results.filter((item) => item.status === "error").length;
  const unmatchedPlans = Array.isArray(options.replyPlans)
    ? options.replyPlans
        .filter((plan) => !processedPlanIds.has(plan.id))
        .map((plan) => ({
          id: plan.id,
          username: plan.username,
          commentText: plan.commentText,
          publishText: plan.publishText,
          replyMessage: plan.replyMessage
        }))
    : [];
  const elapsedMs = Date.now() - startedAt;

  logReplyFilterDebug("reply flow finished", {
    exitReason,
    exitDetails,
    elapsedMs,
    repliedCount,
    actedCount,
    totalProcessed: results.length,
    matchedPlanCount: processedPlanIds.size,
    unmatchedPlanCount: unmatchedPlans.length
  });

  return {
    replyDryRun: Boolean(options.replyDryRun),
    exitReason,
    exitDetails,
    elapsedMs,
    configuredTimeoutMs: timeoutMs,
    configuredIdleMs: options.idleMs,
    configuredReplyTimeoutMs: options.replyTimeoutMs,
    configuredReplySettleMs: options.replySettleMs,
    repliedCount,
    actedCount,
    dryRunCount,
    skippedCount,
    errorCount,
    totalProcessed: results.length,
    matchedPlanCount: processedPlanIds.size,
    unmatchedPlanCount: unmatchedPlans.length,
    unmatchedPlans,
    results
  };
}
