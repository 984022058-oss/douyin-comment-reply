/* ============================================================
   抖音评论自动回复 · 管理面板前端逻辑
   ============================================================ */

(() => {
  "use strict";

  // ---------- 状态 ----------
  let tasks = [];           // 任务列表
  let activeTaskId = null;  // 正在查看日志的任务
  let recentTaskId = null;  // 最近回复记录刷新任务（独立于 activeTaskId，避免误停）
  let statusTimer = null;
  let dbStatsTimer = null;

  const $ = (sel) => document.querySelector(sel);

  // 统一回复文案（用户指定）：引导粉丝看主页领取
  const DEFAULT_REPLY_TEXT = "来了~可以看看我的主页简介来领取";

  // ---------- 通用请求 ----------
  async function api(path, options = {}) {
    const resp = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...options
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${resp.status})`);
    }
    return data;
  }

  // ---------- 状态栏 ----------
  async function refreshStatus() {
    try {
      const s = await api("/api/status");
      const dot = document.querySelector(".dot");
      const text = $("#serverStatusText");
      dot.classList.add("ok");
      text.textContent = "服务正常";

      if (!s.profileExists) {
        const loginEl = $("#statLogin");
        loginEl.textContent = "未登录（无 profile）";
        loginEl.style.color = "var(--danger)";
        $("#accountMeta").textContent = "先运行 node server/login.mjs 扫码登录";
      } else {
        // 显示「实际读到的账号」，而不是只看 Cookie 文件存在就写「已登录」
        renderAccount();
      }
    } catch (e) {
      const dot = document.querySelector(".dot");
      dot.classList.remove("ok");
      dot.classList.add("bad");
      $("#serverStatusText").textContent = "连接失败";
    }
  }

  // ---------- 当前登录账号（读到哪个号就显示哪个号） ----------
  let cachedAccount = null;

  function renderAccount() {
    const el = $("#statLogin");
    const meta = $("#accountMeta");
    const a = cachedAccount;
    if (!a || !a.ok) {
      el.textContent = "未识别";
      el.style.color = "var(--danger)";
      meta.textContent = a?.message || "点击 🔄 读取当前登录的账号";
      return;
    }
    el.textContent = a.nickname || "已登录";
    el.style.color = "var(--success)";
    const bits = [];
    if (a.douyinId) bits.push("抖音号 " + a.douyinId);
    if (a.followers) bits.push("粉丝 " + a.followers);
    if (a.likes) bits.push("获赞 " + a.likes);
    const t = a.fetchedAt
      ? new Date(a.fetchedAt).toLocaleTimeString("zh-CN", { hour12: false })
      : "";
    meta.textContent = bits.join(" · ") + (t ? " · 读取于 " + t : "");
  }

  async function loadAccountInfo() {
    const d = await api("/api/account").catch(() => ({ exists: false }));
    cachedAccount = d.exists ? d.account : null;
    renderAccount();
    return d;
  }

  async function refreshAccountInfo() {
    const btn = $("#btnRefreshAccount");
    const meta = $("#accountMeta");
    btn.disabled = true;
    meta.textContent = "正在读取当前登录账号（约 5–10 秒）…";
    try {
      await api("/api/account/refresh", { method: "POST" });
      await loadAccountInfo();
    } catch (e) {
      meta.textContent = "读取失败：" + e.message;
    } finally {
      btn.disabled = false;
    }
  }

  // DB 统计独立刷新（防止 DB 卡住导致 status 端点 hang）
  async function refreshDbStats() {
    try {
      const s = await api("/api/db-stats");
      const d = s.db || {};
      $("#statTotal").textContent = d.total ?? "—";
      $("#statUnreplied").textContent = d.unreplied ?? "—";
      $("#statReplied").textContent = d.replied ?? "—";
    } catch {
      $("#statTotal").textContent = "—";
      $("#statUnreplied").textContent = "—";
      $("#statReplied").textContent = "—";
    }
  }

  // ---------- 全账号自动回复 ----------
  async function doAutoReply() {
    const replyText = ($("#autoReplyText").value.trim()) || DEFAULT_REPLY_TEXT;
    const interval = Number($("#autoInterval").value || 0);
    const limit = Number($("#autoLimit").value || 500);
    const dryRun = $("#autoDryRun").checked;
    const headless = $("#autoHeadless").checked;
    const topN = Number($("#autoTopN").value || 5);
    // 非法数字会被 JSON.stringify 变成 null，后端把 null 当「未提供」静默回退默认值
    if (!Number.isFinite(interval) || interval < 0 || interval > 1440) { alert("轮询间隔须为 0-1440 的数字"); return; }
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) { alert("评论上限须为 1-5000 的整数"); return; }
    if (!Number.isInteger(topN) || topN < 0 || topN > 100) { alert("作品数须为 0-100 的整数"); return; }

    const scopeText = topN > 0 ? `最新 ${topN} 个作品` : "全部作品";
    const modeText = headless ? "无头模式（后台静默运行，不弹窗）" : "有头模式（弹出浏览器窗口）";
    const confirmMsg = dryRun
      ? `【试运行】将识别账号下${scopeText}并模拟回复（不真正发送）。\n${modeText}，继续？`
      : interval > 0
        ? `将对账号下${scopeText}执行自动回复，每 ${interval} 分钟轮询一次。已回复的会自动跳过。\n\n统一文案：「${replyText}」\n${modeText}\n\n⚠️ 请确认已登录创作者中心，继续？`
        : `将对账号下${scopeText}执行一次自动回复。已回复的会自动跳过。\n\n统一文案：「${replyText}」\n${modeText}\n\n⚠️ 请确认已登录创作者中心，继续？`;
    if (!confirm(confirmMsg)) return;

    const btn = $("#btnAutoReply");
    btn.disabled = true;
    btn.textContent = "⏳ 执行中…";

    try {
      const r = await api("/api/auto-reply", {
        method: "POST",
        body: JSON.stringify({ replyText, interval, limit, dryRun, headless, topN })
      });
      activeTaskId = r.taskId;
      $("#btnAutoStop").disabled = false;
      showNotice("#autoNotice", `任务已启动（${scopeText}）：统一回复「${r.replyText}」${interval > 0 ? `，每 ${interval} 分钟轮询` : "，单轮执行"}。${r.headless ? "无头模式后台运行，不弹窗。" : "有头模式，浏览器会打开操作。"}可在任务日志查看进度。`, "");
      await refreshTasks();
      pollTask(r.taskId);
    } catch (e) {
      alert("启动失败: " + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "🚀 全账号自动回复";
    }
  }

  async function doAutoStop() {
    // 停止的是「正在运行的 auto-reply 任务」，而不是日志区当前选中的任务
    // （activeTaskId 可能已被其他任务覆盖，误停 recent-works 会中断刷新）
    const autoTask = tasks.find((t) => t.mode === "auto-reply" && t.status === "running");
    if (!autoTask) {
      alert("没有正在运行的全账号自动回复任务");
      return;
    }
    if (!confirm("确定停止当前全账号自动回复任务？")) return;
    try {
      await api(`/api/tasks/${autoTask.id}/stop`, { method: "POST" });
      $("#btnAutoStop").disabled = true;
      showNotice("#autoNotice", "已发送停止请求，正在终止...", "");
    } catch (e) {
      alert("停止失败: " + e.message);
    }
  }

  async function loadAutoSummary() {
    try {
      const d = await api("/api/auto-reply/summary");
      const wrap = $("#autoSummary");
      if (!d.exists || !d.summary) {
        wrap.hidden = true;
        return;
      }
      const s = d.summary;
      const rows = (s.details || [])
        .map(
          (it) => `<tr>
            <td>${escapeHtml(it.title || "")}</td>
            <td>${escapeHtml(Number(it.exported) || 0)}</td>
            <td>${escapeHtml(Number(it.replied) || 0)}</td>
            <td>${it.error ? '<span class="badge empty-b">失败</span>' : '<span class="badge ready">完成</span>'}</td>
          </tr>`
        )
        .join("");
      wrap.hidden = false;
      wrap.innerHTML = `
        <h3>📊 最近一轮全账号汇总</h3>
        <div class="summary-grid">
          <div class="summary-item"><div class="num">${escapeHtml(Number(s.works) || 0)}</div><div class="lbl">作品数</div></div>
          <div class="summary-item"><div class="num">${escapeHtml(Number(s.exported) || 0)}</div><div class="lbl">导出评论</div></div>
          <div class="summary-item"><div class="num">${escapeHtml(Number(s.replied) || 0)}</div><div class="lbl">回复成功</div></div>
        </div>
        <div class="summary-details">
          <table>
            <thead><tr><th>作品</th><th>导出</th><th>回复</th><th>状态</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`;
    } catch (e) {
      console.error("加载汇总失败", e);
    }
  }

  // ---------- 最近回复记录 ----------
  async function loadRecentWorks() {
    try {
      const d = await api("/api/recent-works");
      const tbody = $("#recentBody");
      if (!d.exists || !Array.isArray(d.works) || d.works.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="empty">暂无数据，点击「🔄 刷新数据」抓取</td></tr>`;
        $("#recentHint").textContent = "近 20 条视频数据";
        return;
      }
      const works = d.works.slice(0, 20);
      $("#recentHint").textContent = `共 ${d.count} 条 · 抓取于 ${formatTime(d.fetchedAt)}`;
      tbody.innerHTML = works
        .map(
          (w, i) => `<tr>
            <td class="col-idx">${i + 1}</td>
            <td class="recent-title">${escapeHtml(w.title || "")}</td>
            <td class="recent-date">${escapeHtml(w.publishText || "")}</td>
            <td class="recent-num col-num">💬 ${escapeHtml(Number(w.commentCount) || 0)}</td>
            <td class="recent-num col-num">▶️ ${escapeHtml(w.playCount || "-")}</td>
            <td class="recent-num col-num">👍 ${escapeHtml(Number(w.likeCount) || 0)}</td>
          </tr>`
        )
        .join("");
    } catch (e) {
      console.error("加载最近记录失败", e);
    }
  }

  function formatTime(iso) {
    if (!iso) return "未知时间";
    try {
      const d = new Date(iso);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch {
      return iso;
    }
  }

  async function refreshRecentWorks() {
    const btn = $("#btnRefreshRecent");
    btn.disabled = true;
    btn.textContent = "⏳ 抓取中…";
    const notice = $("#recentNotice");
    notice.hidden = false;
    notice.textContent = "正在抓取内容管理页数据，约需 15-30 秒...";

    try {
      const r = await api("/api/recent-works/refresh", { method: "POST", body: JSON.stringify({ limit: 20 }) });
      recentTaskId = r.taskId;
      await refreshTasks();
      pollRecent(r.taskId);
    } catch (e) {
      notice.className = "notice error";
      notice.textContent = "抓取失败: " + e.message;
      btn.disabled = false;
      btn.textContent = "🔄 刷新数据";
    }
  }

  function pollRecent(taskId) {
    const timer = setInterval(async () => {
      try {
        const d = await api(`/api/tasks/${taskId}`);
        if (d.task && d.task.status !== "running") {
          clearInterval(timer);
          const btn = $("#btnRefreshRecent");
          btn.disabled = false;
          btn.textContent = "🔄 刷新数据";
          const notice = $("#recentNotice");
          if (d.task.status === "success") {
            await loadRecentWorks();
            notice.hidden = true;
          } else {
            notice.className = "notice error";
            notice.textContent = "抓取失败，请查看任务日志";
          }
          await refreshTasks();
        }
      } catch {
        clearInterval(timer);
        const btn = $("#btnRefreshRecent");
        btn.disabled = false;
        btn.textContent = "🔄 刷新数据";
      }
    }, 2000);
  }

  // ---------- 任务 ----------
  async function refreshTasks() {
    try {
      const d = await api("/api/tasks");
      tasks = d.tasks || [];
      renderTasks();
    } catch (e) {
      console.error("加载任务失败", e);
    }
  }

  function renderTasks() {
    const list = $("#taskList");
    const running = tasks.some((t) => t.status === "running");
    $("#taskState").textContent = running ? "⏳ 有任务进行中…" : "无进行中的任务";

    // 全账号任务运行中时，停止按钮可用
    const autoRunning = tasks.some(
      (t) => t.mode === "auto-reply" && t.status === "running"
    );
    $("#btnAutoStop").disabled = !autoRunning;

    if (tasks.length === 0) {
      list.innerHTML = `<div class="empty">暂无任务记录</div>`;
      return;
    }

    list.innerHTML = tasks.map((t) => {
      const modeLabel = t.mode === "auto-reply" ? "🚀 全账号" : t.mode;
      const stopMark = t.status === "stopped" ? "⏹" : t.status === "success" ? "✓" : t.status === "error" ? "✗" : "…";
      return `
      <div class="task-chip ${t.status} ${t.id === activeTaskId ? "active" : ""}" data-task="${t.id}" title="${escapeHtml(t.args)}">
        <span class="t-dot"></span>
        ${modeLabel} · ${t.id.slice(-4)} ${stopMark}
      </div>`;
    }).join("");

    list.querySelectorAll(".task-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        activeTaskId = chip.dataset.task;
        // renderTasks 内部会在选中项变化时拉一次日志，避免同一点击发两次详情请求
        lastLoadedTaskId = null;
        renderTasks();
      });
    });

    // 仅在选中任务变化且尚未建立轮询时拉一次日志；
    // 此前 renderTasks 每次都被轮询回调触发 → 同一任务每 2s 至少两次详情请求
    if (activeTaskId && activeTaskId !== lastLoadedTaskId && tasks.some((t) => t.id === activeTaskId)) {
      lastLoadedTaskId = activeTaskId;
      loadTaskLog(activeTaskId);
    }
  }

  async function loadTaskLog(taskId) {
    try {
      const d = await api(`/api/tasks/${taskId}`);
      const box = $("#logBox");
      if (!d.task) return;
      box.innerHTML = d.task.logs.map((line) => `<div class="${logClass(line)}">${escapeHtml(line)}</div>`).join("") || '<div class="empty">（无输出）</div>';
      box.scrollTop = box.scrollHeight;

      if (d.task.status === "running") {
        pollTask(taskId);
      } else {
        stopPoll(taskId);
      }
    } catch (e) {
      console.error("加载日志失败", e);
    }
  }

  function logClass(line) {
    if (/失败|错误|error|Error|✗/.test(line)) return "line-err";
    if (/系统/.test(line)) return "line-sys";
    if (/成功|✓|完成/.test(line)) return "line-ok";
    return "";
  }

  // ---------- 轮询 ----------
  let lastLoadedTaskId = null;
  const polling = new Map();
  function pollTask(taskId) {
    if (polling.has(taskId)) return;
    const timer = setInterval(async () => {
      try {
        const d = await api(`/api/tasks/${taskId}`);
        const box = $("#logBox");
        if (d.task) {
          box.innerHTML = d.task.logs.map((line) => `<div class="${logClass(line)}">${escapeHtml(line)}</div>`).join("") || '<div class="empty">（无输出）</div>';
          box.scrollTop = box.scrollHeight;
          if (d.task.status !== "running") {
            clearInterval(timer);
            polling.delete(taskId);
            await refreshTasks();
            await refreshStatus();
            if (d.task.status === "success" && d.task.mode === "auto-reply") {
              await loadAutoSummary();
            }
          }
        }
      } catch (e) {
        clearInterval(timer);
        polling.delete(taskId);
      }
    }, 2000);
    polling.set(taskId, timer);
  }

  function stopPoll(taskId) {
    const timer = polling.get(taskId);
    if (timer) clearInterval(timer);
    polling.delete(taskId);
  }

  // ---------- 工具 ----------
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showNotice(sel, msg, type) {
    const el = $(sel);
    el.hidden = false;
    el.textContent = msg;
    el.className = "notice" + (type === "error" ? " error" : type === "" ? "" : " " + type);
  }

  // ---------- 事件绑定 ----------
  function bind() {
    $("#btnRefreshTasks").addEventListener("click", refreshTasks);
    $("#btnAutoReply").addEventListener("click", doAutoReply);
    $("#btnAutoStop").addEventListener("click", doAutoStop);
    $("#btnRefreshRecent").addEventListener("click", refreshRecentWorks);
    $("#btnRefreshAccount").addEventListener("click", refreshAccountInfo);
  }

  // ---------- 初始化 ----------
  async function init() {
    bind();
    await refreshStatus();
    const acc = await loadAccountInfo();
    await refreshTasks();
    await loadAutoSummary();
    await loadRecentWorks();
    await refreshDbStats();
    statusTimer = setInterval(refreshStatus, 15000);
    dbStatsTimer = setInterval(refreshDbStats, 30000);
    // 首次无账号缓存时自动读一次（异步，不阻塞面板渲染）
    if (!acc.exists) refreshAccountInfo();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
