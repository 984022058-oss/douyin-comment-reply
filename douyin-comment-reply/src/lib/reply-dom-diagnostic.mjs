/**
 * 诊断脚本：分析抖音评论区点击"回复"后的 DOM 结构
 *
 * 用途：在 dry-run 模式下运行，帮助确定回复输入框和发送按钮的实际 DOM 位置。
 *
 * 使用方式：
 *   node src/comment-workflow.mjs reply --plan-file ... --dry-run --keep-open
 *
 * 然后在另一个终端运行此脚本（需要连接到同一个浏览器实例）。
 */

import { chromium } from "playwright";

const BROWSER_WSL_URL = process.env.BROWSER_WSL_URL || "";

export async function diagnoseReplyDom(page) {
  console.log("=== 回复 DOM 诊断开始 ===\n");

  const result = await page.evaluate(() => {
    const normalize = (v = "") => v.replace(/\s+/g, " ").trim();

    // 1. 找到所有 comment-block 元素
    const blocks = Array.from(document.querySelectorAll("[data-codex-comment-block]"));
    console.log(`[diag] 找到 ${blocks.length} 个 comment-block 元素`);

    // 2. 找到所有 contenteditable="true" 的元素
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"]'));
    const editableInfo = editables.map((el, i) => ({
      index: i,
      tagName: el.tagName,
      className: (el.className || "").toString().slice(0, 100),
      text: normalize(el.textContent || "").slice(0, 50),
      rect: el.getBoundingClientRect(),
      parentChain: (() => {
        const chain = [];
        let cur = el;
        for (let j = 0; j < 8 && cur && cur !== document.body; j++) {
          chain.push({
            tag: cur.tagName,
            class: (cur.className || "").toString().slice(0, 60),
            id: cur.id || "",
            hasCommentBlock: cur.hasAttribute?.("data-codex-comment-block"),
            commentBlockValue: cur.getAttribute?.("data-codex-comment-block") || ""
          });
          cur = cur.parentElement;
        }
        return chain;
      })()
    }));

    // 3. 找到所有"回复"按钮
    const allCandidates = Array.from(document.querySelectorAll("button, div, span, a"));
    const replyButtons = allCandidates.filter(
      (node) => normalize(node.textContent || "") === "回复"
    ).map((node, i) => ({
      index: i,
      tagName: node.tagName,
      className: (node.className || "").toString().slice(0, 100),
      isInCommentBlock: (() => {
        let cur = node;
        while (cur && cur !== document.body) {
          if (cur.hasAttribute?.("data-codex-comment-block")) {
            return cur.getAttribute("data-codex-comment-block");
          }
          cur = cur.parentElement;
        }
        return null;
      })(),
      parentChain: (() => {
        const chain = [];
        let cur = node;
        for (let j = 0; j < 6 && cur && cur !== document.body; j++) {
          chain.push({
            tag: cur.tagName,
            class: (cur.className || "").toString().slice(0, 60),
            id: cur.id || "",
            hasCommentBlock: cur.hasAttribute?.("data-codex-comment-block")
          });
          cur = cur.parentElement;
        }
        return chain;
      })()
    }));

    // 4. 找到所有"发送"按钮
    const sendButtons = allCandidates.filter(
      (node) => normalize(node.textContent || "") === "发送"
    ).map((node, i) => ({
      index: i,
      tagName: node.tagName,
      className: (node.className || "").toString().slice(0, 100),
      isInCommentBlock: (() => {
        let cur = node;
        while (cur && cur !== document.body) {
          if (cur.hasAttribute?.("data-codex-comment-block")) {
            return cur.getAttribute("data-codex-comment-block");
          }
          cur = cur.parentElement;
        }
        return null;
      })(),
      parentChain: (() => {
        const chain = [];
        let cur = node;
        for (let j = 0; j < 6 && cur && cur !== document.body; j++) {
          chain.push({
            tag: cur.tagName,
            class: (cur.className || "").toString().slice(0, 60),
            id: cur.id || "",
            hasCommentBlock: cur.hasAttribute?.("data-codex-comment-block")
          });
          cur = cur.parentElement;
        }
        return chain;
      })()
    }));

    // 5. 分析 comment-block 的边界
    const blockAnalysis = blocks.map((block, i) => {
      const blockId = block.getAttribute("data-codex-comment-block");
      const blockRect = block.getBoundingClientRect();
      const editablesInBlock = block.querySelectorAll('[contenteditable="true"]').length;
      const sendButtonsInBlock = Array.from(block.querySelectorAll("button, div, span, a")).filter(
        (n) => normalize(n.textContent || "") === "发送"
      ).length;
      const replyButtonsInBlock = Array.from(block.querySelectorAll("button, div, span, a")).filter(
        (n) => normalize(n.textContent || "") === "回复"
      ).length;
      return {
        blockId,
        tagName: block.tagName,
        className: (block.className || "").toString().slice(0, 100),
        rect: blockRect,
        editablesInBlock,
        sendButtonsInBlock,
        replyButtonsInBlock,
        innerHTMLpreview: block.innerHTML.slice(0, 200)
      };
    });

    return {
      editableInfo,
      replyButtons,
      sendButtons,
      blockAnalysis
    };
  });

  console.log("=== Contenteditable 元素 ===");
  for (const ed of result.editableInfo) {
    console.log(`  [${ed.index}] <${ed.tagName}> class="${ed.className}"`);
    console.log(`    text: "${ed.text}"`);
    console.log(`    rect: top=${Math.round(ed.rect.top)} left=${Math.round(ed.rect.left)} w=${Math.round(ed.rect.width)} h=${Math.round(ed.rect.height)}`);
    console.log(`    parentChain:`);
    for (const p of ed.parentChain) {
      console.log(`      <${p.tag}> class="${p.class}" id="${p.id}" commentBlock=${p.hasCommentBlock ? p.commentBlockValue : "none"}`);
    }
    console.log();
  }

  console.log("=== 回复按钮 ===");
  for (const btn of result.replyButtons) {
    console.log(`  [${btn.index}] <${btn.tagName}> class="${btn.className}"`);
    console.log(`    isInCommentBlock: ${btn.isInCommentBlock ?? "none"}`);
    console.log(`    parentChain:`);
    for (const p of btn.parentChain) {
      console.log(`      <${p.tag}> class="${p.class}" id="${p.id}" commentBlock=${p.hasCommentBlock}`);
    }
    console.log();
  }

  console.log("=== 发送按钮 ===");
  for (const btn of result.sendButtons) {
    console.log(`  [${btn.index}] <${btn.tagName}> class="${btn.className}"`);
    console.log(`    isInCommentBlock: ${btn.isInCommentBlock ?? "none"}`);
    console.log(`    parentChain:`);
    for (const p of btn.parentChain) {
      console.log(`      <${p.tag}> class="${p.class}" id="${p.id}" commentBlock=${p.hasCommentBlock}`);
    }
    console.log();
  }

  console.log("=== Comment Block 分析 ===");
  for (const block of result.blockAnalysis) {
    console.log(`  [${block.blockId}] <${block.tagName}> class="${block.className}"`);
    console.log(`    rect: top=${Math.round(block.rect.top)} left=${Math.round(block.rect.left)} w=${Math.round(block.rect.width)} h=${Math.round(block.rect.height)}`);
    console.log(`    editables: ${block.editablesInBlock}, sendButtons: ${block.sendButtonsInBlock}, replyButtons: ${block.replyButtonsInBlock}`);
    console.log(`    innerHTML preview: ${block.innerHTMLpreview}`);
    console.log();
  }

  console.log("=== 诊断结束 ===");
  return result;
}

/**
 * 分析点击回复按钮前后的 DOM 变化
 */
export async function diagnoseReplyClick(page) {
  console.log("=== 回复点击前后 DOM 变化诊断 ===\n");

  // 点击前的状态
  const before = await page.evaluate(() => {
    const normalize = (v = "") => v.replace(/\s+/g, " ").trim();
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"]'));
    return editables.map((el) => ({
      tag: el.tagName,
      class: (el.className || "").toString().slice(0, 80),
      text: normalize(el.textContent || "").slice(0, 50),
      top: Math.round(el.getBoundingClientRect().top)
    }));
  });
  console.log("点击前 contenteditable 元素:", JSON.stringify(before, null, 2));

  // 找到第一个评论的回复按钮并点击
  const clicked = await page.evaluate(() => {
    const normalize = (v = "") => v.replace(/\s+/g, " ").trim();
    const blocks = document.querySelectorAll("[data-codex-comment-block]");
    if (blocks.length === 0) return { error: "no comment blocks found" };

    const firstBlock = blocks[0];
    const replyBtn = Array.from(firstBlock.querySelectorAll("button, div, span, a")).find(
      (n) => normalize(n.textContent || "") === "回复"
    );
    if (!replyBtn) return { error: "no reply button in first block" };

    replyBtn.click();
    return {
      clicked: true,
      blockId: firstBlock.getAttribute("data-codex-comment-block"),
      btnTag: replyBtn.tagName,
      btnClass: (replyBtn.className || "").toString().slice(0, 80)
    };
  });
  console.log("点击回复按钮:", JSON.stringify(clicked, null, 2));

  // 等待 DOM 更新
  await page.waitForTimeout(2000);

  // 点击后的状态
  const after = await page.evaluate(() => {
    const normalize = (v = "") => v.replace(/\s+/g, " ").trim();
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"]'));
    return editables.map((el) => {
      const parentChain = [];
      let cur = el;
      for (let j = 0; j < 6 && cur && cur !== document.body; j++) {
        parentChain.push({
          tag: cur.tagName,
          class: (cur.className || "").toString().slice(0, 60),
          hasCommentBlock: cur.hasAttribute?.("data-codex-comment-block") || false
        });
        cur = cur.parentElement;
      }
      return {
        tag: el.tagName,
        class: (el.className || "").toString().slice(0, 80),
        text: normalize(el.textContent || "").slice(0, 50),
        top: Math.round(el.getBoundingClientRect().top),
        parentChain
      };
    });
  });
  console.log("点击后 contenteditable 元素:", JSON.stringify(after, null, 2));

  // 找到新出现的发送按钮
  const sendButtons = await page.evaluate(() => {
    const normalize = (v = "") => v.replace(/\s+/g, " ").trim();
    return Array.from(document.querySelectorAll("button, div, span, a"))
      .filter((n) => normalize(n.textContent || "") === "发送")
      .map((n) => {
        const parentChain = [];
        let cur = n;
        for (let j = 0; j < 6 && cur && cur !== document.body; j++) {
          parentChain.push({
            tag: cur.tagName,
            class: (cur.className || "").toString().slice(0, 60),
            hasCommentBlock: cur.hasAttribute?.("data-codex-comment-block") || false
          });
          cur = cur.parentElement;
        }
        return {
          tag: n.tagName,
          class: (n.className || "").toString().slice(0, 80),
          parentChain
        };
      });
  });
  console.log("发送按钮:", JSON.stringify(sendButtons, null, 2));

  console.log("=== 诊断结束 ===");
  return { before, clicked, after, sendButtons };
}
