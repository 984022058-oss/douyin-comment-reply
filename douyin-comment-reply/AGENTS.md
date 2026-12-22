# AGENTS.md — 抖音评论区自动回复

## 项目定位
基于 Playwright 自动回复抖音评论区（创作者中心）的工具，附 Web 管理面板，支持全账号轮询自动回复。

## 怎么跑起来
```bash
# 1. 登录（首次）
node server/login.mjs          # 弹窗扫码登录 creator.douyin.com

# 2. 启动 Web 面板（端口 8787 或 8799）
node server.mjs                # 访问 http://localhost:8787
PORT=8799 node server.mjs      # 8787 被沙箱僵尸 socket 占用时用 8799
```

## 技术栈
Node.js (ESM) + Playwright + better-sqlite3 + Express + 原生 HTML/JS

## 目录与约定
- `server.mjs` — Express 后端，端口 8787（PORT 环境变量可改，沙箱下用 8799）；DB 查询走 fork 子进程
- `server/` — auto-all.mjs（全账号回复）、recent-works.mjs（最近作品）、login.mjs（登录）、observe.mjs（观察浏览器）、db-worker.mjs（DB 查询 worker，读 DB_PATH env）、reply-cli.mjs（单作品回复执行器）
- `public/` — Web 面板前端（index.html / style.css / app.js，纯原生）
- `src/` — 上游脚本（comment-workflow.mjs 为核心工作流，勿改其函数签名）
- `.playwright/douyin-profile/` — 登录态（30 天有效）
- `data/runtime/douyin-creator.db` — 现役去重数据库（reply_count>=1 视为已回复；旧 `data/douyin-creator.db` 被沙箱锁住已弃用）
- `comments-output/runtime/` — **运行产物目录**（list-works/summary/plan/result/recent-works.json 全在此，必须用 runtime 不能用 auto）
- `comments-output/auto/` — 旧目录（已被沙箱 safe-delete 钩子锁住，覆盖写会 EPERM，勿再使用）
- 根目录 `comments-output/recent-works.json` — 旧文件残留（已不再被引用，勿覆盖写）

## 已知坑（必读）
- **新版 Chromium 1234 Cookie 路径**：`Default/Network/Cookies`（旧路径 `Default/Cookies` 已废弃，检测登录态必须查新路径）
- **沙箱 safe-delete 钩子锁文件**：WorkBuddy 沙箱会拦截对旧文件的覆盖写/删除（EPERM 或 SQLite readonly）——**DB 和运行产物必须用 runtime/ 新目录**：
  - DB：`data/runtime/douyin-creator.db`（旧 `data/douyin-creator.db` 已被锁，写会报 readonly database）
  - 运行产物：`comments-output/runtime/`（list-works/summary/plan/result/recent-works.json 全在此）
  - 不要覆盖已存在的旧文件；新文件/新目录可正常写
- **停止任务必须杀进程树**：Windows 下 `taskkill /PID <pid> /T /F`，否则 Chrome 孙进程残留锁住 profile（报"已在另一个会话中打开"）；TaskStop 只杀 node 壳，Chrome 孙进程需另行清理
- **replyComments 无返回值**：统计须从结果 JSON 读取；若 result JSON 含 `dbRecordError` 字段 = DB 记录失败，有重复回复风险，需人工处理
- **作品列表可能混入「0」脏数据**：auto-all.mjs 已过滤纯数字/过短标题
- **page.evaluate 内不能用 Playwright 伪类**（`:has-text()`），需用 Array.from + textContent
- **headless 可能被抖音拦截**：正式轮询建议有头 + 窗口最小化（launchPersistentPage 的 startMinimized 选项）
- **auto-all 测试必须加 --dry-run**：否则会真实发送回复（曾误发 5 条「测试」文案）
- **任务互斥**：server.mjs 已加 profile 互斥锁，浏览器任务（auto-reply/recent-works/login/observe）运行时并发启动会被 409 拒绝；停止任务时锁立即释放
- **产物文件名带 hash 后缀**：auto-all.mjs 的 sanitizeFileName 追加标题 md5 前 8 位，防止不同作品标题前 40 字符相同导致文件互相覆盖

## 当前状态
- 面板精简为：「🚀 全账号轮询自动回复」+「📊 最近回复记录」+「📋 任务日志」
- 浏览器窗口默认最小化启动 + 不抢焦点（login/observe 场景显式 bringToFront）
- DB 统计走 fork 子进程（db-worker.mjs），SQLite 卡死不影响主进程；worker 崩溃自动重启
- 统一回复文案：「来了~可以看看我的主页简介来领取」（面板可改）
- 群聊自动通过：由抖音 App 原生「群管理→进群门槛→自动通过」实现，不在本工具内
- DB 写入安全：回复成功后先写 DB（reply_count 递增）再落结果文件，DB 失败会记录 dbRecordError 到结果 JSON
- 回复匹配安全：plan 有正文时必须校验正文匹配（username_only 仅用于 plan 无正文的兜底），防止文案发到同用户另一条评论
- **发送验证（2026-08-17 二次修复）**：点击发送后验证「回复线程出现」（评论块内出现「查看N条回复」/「收起」）或「评论从列表消失」才算 replied。⚠️ 不能用「评论是否仍在未回复列表」作唯一失败信号——**抖音评论列表发送后不实时刷新**，已回复的评论仍会短暂显示在未回复列表中，会误判失败导致下一轮重复回复
- **发送按钮定位（2026-08-17 修复）**：页面同时存在「作者评论输入框」和「回复输入框」两个「发送」按钮，`getByText("发送").first()` 会选到作者评论框的发送按钮导致回复发不出去/发成作者评论。必须在回复输入框的父容器（reply-content/wrap）内查找发送按钮
- **DB 双向对账（2026-08-17 修复）**：exportUnrepliedComments 以抖音页面为准——
  - 页面「未回复」列表出现但 DB 标 reply_count>=1（点击即计成功误标）→ 重置为 0 重新导出
  - 页面评论块出现「查看N条回复」（hasReplyThread）但 DB 标未回复 → 标记已回复并跳过（防重复回复）
- dry-run 不写 replyMessage 到 DB（避免污染去重数据）
- 失败评论重试上限：同一评论连续失败 3 次后放弃，避免饿死其他评论

## 最近运行态（2026-08-17 01:20 快照，新会话接手前先核实）
- **服务**：`PORT=8799 node server.mjs` 运行中（8787 端口在沙箱里有僵尸 socket，勿用 8787）
- **登录态**：✅ 有效（profile `.playwright/douyin-profile`）
- **DB**：`data/runtime/douyin-creator.db`（137 条评论 / 102 已回复 / 35 待回复）
- **轮询任务**：正式轮询运行中（task-1，interval=10 分钟、每作品 500、有头模式）——当前抖音端「未回复」列表已清空（此前任务实际发送成功），每轮全跳过属正常
- **每作品评论上限**：默认 500（前端/API/CLI 三处已改）
- **核实命令**：`curl -s localhost:8799/api/status`、`curl -s localhost:8799/api/tasks`、`curl -s localhost:8799/api/db-stats`
- **注意**：任务互斥已启用（并发启动浏览器任务返回 409）；`comments-output/recent-works.json` 已迁移到 `runtime/recent-works.json`；项目根有若干 `.xxx-probe.mjs` 临时探针文件（沙箱 safe-delete 拦截删除，隐藏文件不影响运行，可忽略或手动清理）
