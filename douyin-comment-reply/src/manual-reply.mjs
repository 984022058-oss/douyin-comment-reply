#!/usr/bin/env node

/**
 * 手动回复抖音评论 - 解决官方 reply-flow.mjs 的 bug
 * 
 * 用法:
 *   node src/manual-reply.mjs --profile ~/.hermes/chrome-profile --user "Glamournail" --reply "回复内容"
 *   node src/manual-reply.mjs --profile ~/.hermes/chrome-profile --plan comments-output/auto-reply-plan.json
 * 
 * 参数:
 *   --profile <path>   Playwright 配置路径（必填）
 *   --user <username>  目标用户名（单条回复模式）
 *   --reply <text>     回复内容（单条回复模式）
 *   --plan <path>      回复计划 JSON 文件（批量回复模式）
 *   --video <keyword>  视频关键词（可选，默认自动检测）
 *   --keep-open        回复后保持浏览器打开
 *   --debug            打印调试信息
 */

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ============================================================
// 参数解析
// ============================================================

function parseArgs() {
  const args = process.argv.slice(2);
  const config = {
    profile: '',
    user: '',
    reply: '',
    plan: '',
    video: '',
    keepOpen: false,
    debug: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--profile':
        config.profile = args[++i];
        break;
      case '--user':
        config.user = args[++i];
        break;
      case '--reply':
        config.reply = args[++i];
        break;
      case '--plan':
        config.plan = args[++i];
        break;
      case '--video':
        config.video = args[++i];
        break;
      case '--keep-open':
        config.keepOpen = true;
        break;
      case '--debug':
        config.debug = true;
        break;
    }
  }

  return config;
}

// ============================================================
// 核心函数
// ============================================================

const log = (msg, debug = false) => {
  if (!debug || process.env.DEBUG) {
    console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);
  }
};

/**
 * 找到目标用户的评论并点击回复按钮
 */
async function findAndClickReply(page, username, debug = false) {
  log(`找 ${username} 的评论...`, debug);

  // 先滚动到目标评论
  await page.evaluate((user) => {
    const all = Array.from(document.querySelectorAll('*'));
    for (let i = 0; i < all.length; i++) {
      const t = all[i].innerText || '';
      if (t.indexOf(user) >= 0 && t.length < 200) {
        all[i].scrollIntoView({ behavior: 'smooth', block: 'center' });
        return 'scrolled';
      }
    }
    return 'not found';
  }, username);
  await page.waitForTimeout(2000);

  // 从文本节点向上遍历找回复按钮
  const result = await page.evaluate((user) => {
    const all = Array.from(document.querySelectorAll('*'));
    let targetEl = null;

    // 找包含用户名的最小文本节点
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      let directText = '';
      for (let j = 0; j < el.childNodes.length; j++) {
        if (el.childNodes[j].nodeType === 3) {
          directText += el.childNodes[j].textContent;
        }
      }
      if (directText.indexOf(user) >= 0) {
        targetEl = el;
        break;
      }
    }

    if (!targetEl) return { success: false, error: 'targetEl not found' };

    // 向上遍历找最近的"回复"按钮
    let current = targetEl;
    for (let depth = 0; depth < 15; depth++) {
      current = current.parentElement;
      if (!current) break;

      const replyBtns = current.querySelectorAll('*');
      for (let j = 0; j < replyBtns.length; j++) {
        if ((replyBtns[j].innerText || '').trim() === '回复' && replyBtns[j].offsetParent !== null) {
          const replyParent = replyBtns[j].parentElement;
          if (replyParent && current.contains(replyParent)) {
            replyBtns[j].click();
            return { success: true, depth };
          }
        }
      }
    }

    return { success: false, error: 'reply button not found' };
  }, username);

  if (result.success) {
    log(`  ✅ 点击回复按钮成功 (depth=${result.depth})`, debug);
  } else {
    log(`  ❌ ${result.error}`, debug);
  }

  return result.success;
}

/**
 * 输入回复文本
 */
async function typeReply(page, text, debug = false) {
  log('找回复输入框...', debug);

  const inputs = page.locator('div[contenteditable="true"]');
  const inputCount = await inputs.count();
  log(`  找到 ${inputCount} 个输入框`, debug);

  // 取最后一个（新出现的回复输入框）
  const targetInput = inputCount >= 2 ? inputs.nth(inputCount - 1) : inputs.first();

  await targetInput.click();
  await page.waitForTimeout(300);
  await page.keyboard.type(text, { delay: 10 });
  await page.waitForTimeout(1000);

  log('  ✅ 输入完成', debug);
  return true;
}

/**
 * 点击发送按钮
 */
async function clickSend(page, debug = false) {
  // 本旁路脚本不接入 DB 去重、不做回复线程验证，直接用会对已回复用户重复发送。
  // 默认只模拟；确需真实发送须显式加 --send，且优先改用 Web 面板主链路。
  if (!process.argv.includes('--send')) {
    log('  🛑 未加 --send，跳过真实发送（模拟模式）。请改用 Web 面板走完整去重链路。', debug);
    return false;
  }
  log('找发送按钮...', debug);

  const sendButtons = page.locator('button:has-text("发送")');
  const sendCount = await sendButtons.count();
  log(`  找到 ${sendCount} 个发送按钮`, debug);

  if (sendCount >= 2) {
    // 第二个是回复级的发送按钮
    await sendButtons.nth(1).click();
  } else if (sendCount === 1) {
    await sendButtons.first().click();
  } else {
    log('  ❌ 未找到发送按钮', debug);
    return false;
  }

  await page.waitForTimeout(3000);

  // 检查是否有成功提示
  const body = await page.evaluate(() => document.body.innerText);
  if (body.includes('回复成功')) {
    log('  ✅ 发送成功（页面显示"回复成功"）', debug);
    return true;
  } else {
    log('  ⚠️ 未确认发送状态', debug);
    return false;
  }
}

/**
 * 选择指定视频
 */
async function selectWork(page, keyword, debug = false) {
  log(`选择视频: ${keyword}`, debug);

  await page.getByText('选择作品', { exact: true }).click({ timeout: 5000, force: true });
  await page.waitForTimeout(3000);

  if (keyword) {
    await page.getByText(keyword).first().click({ timeout: 5000, force: true });
  } else {
    // 默认选择第一个
    await page.evaluate(() => {
      const items = document.querySelectorAll('.work-list-item, .video-item, [class*="work-item"]');
      if (items.length > 0) items[0].click();
    });
  }

  await page.waitForTimeout(5000);
  log('  ✅ 视频已选择', debug);
}

// ============================================================
// 主流程
// ============================================================

async function main() {
  const config = parseArgs();

  if (!config.profile) {
    console.error('错误: 必须指定 --profile 参数');
    process.exit(1);
  }

  if (!config.user && !config.plan) {
    console.error('错误: 必须指定 --user 或 --plan 参数');
    process.exit(1);
  }

  const userDataDir = config.profile.replace('~', os.homedir());

  console.log('\n🚀 启动抖音评论回复\n');

  // 启动浏览器
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    timeout: 60000,
  });
  const page = context.pages()[0] || await context.newPage();

  try {
    // 打开评论页
    log('打开评论页...');
    await page.goto('https://creator.douyin.com/creator-micro/interactive/comment', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    await page.waitForTimeout(10000);

    // 选择视频
    if (config.video) {
      await selectWork(page, config.video, config.debug);
    }

    // 加载回复计划
    let plans = [];
    if (config.plan) {
      const planData = JSON.parse(fs.readFileSync(config.plan, 'utf8'));
      plans = planData.comments || [];
      log(`加载 ${plans.length} 条回复计划`);
    } else {
      plans = [{ username: config.user, replyMessage: config.reply }];
    }

    // 逐条回复
    let successCount = 0;
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      console.log(`\n--- 回复 ${i + 1}/${plans.length}: ${plan.username} ---`);
      console.log(`  评论: ${plan.commentText || '(未知)'}`);
      console.log(`  回复: ${plan.replyMessage}`);

      // 找回复按钮
      const found = await findAndClickReply(page, plan.username, config.debug);
      if (!found) {
        console.log('  ❌ 跳过: 找不到回复按钮');
        continue;
      }

      // 输入回复
      await typeReply(page, plan.replyMessage, config.debug);

      // 发送
      const sent = await clickSend(page, config.debug);
      if (sent) {
        successCount++;
        console.log('  ✅ 回复成功');
      } else {
        console.log('  ❌ 回复失败');
      }

      // 间隔等待
      if (i < plans.length - 1) {
        await page.waitForTimeout(2000);
      }
    }

    // 截图
    await page.screenshot({ path: path.join(os.homedir(), 'douyin_reply_final.png') });
    console.log(`\n✅ 完成: ${successCount}/${plans.length} 条回复成功`);
    console.log('截图已保存: ~/douyin_reply_final.png');

    // 保持浏览器打开
    if (config.keepOpen) {
      console.log('\n浏览器保持打开，按 Ctrl+C 关闭');
      await new Promise((resolve) => setTimeout(resolve, 300000));
    }
  } finally {
    await context.close();
  }
}

main().catch((err) => {
  console.error('错误:', err.message);
  process.exit(1);
});
