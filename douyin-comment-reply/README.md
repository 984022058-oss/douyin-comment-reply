# 🎯 抖音评论自动回复工具

> 基于 Playwright 的抖音评论自动回复解决方案，支持单条回复和批量回复。

> **⚠️ 本仓库已本地化改造为「Web 面板全账号轮询自动回复」模式，日常使用请以《使用指南.md》为准**（面板启动、轮询配置、DB 路径 `data/runtime/`、运行产物 `comments-output/runtime/` 均已变更，下文 README 为上游原始说明）。

```
┌─────────────────────────────────────────────────────────────┐
│                    抖音评论自动回复                            │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│   ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐  │
│   │ 导出评论 │───▶│ 生成回复 │───▶│ 发送回复 │───▶│ 验证结果 │  │
│   └─────────┘    └─────────┘    └─────────┘    └─────────┘  │
│        │              │              │              │        │
│        ▼              ▼              ▼              ▼        │
│   ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐  │
│   │ Playwright│    │ 模板库  │    │ 精确定位 │    │ 截图验证 │  │
│   └─────────┘    └─────────┘    └─────────┘    └─────────┘  │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## ✨ 功能特点

- 🎯 **精确定位**：从评论文本出发，向上遍历找到正确的回复按钮
- 📝 **模板回复**：内置多套回复模板，根据评论内容自动匹配
- 🔄 **批量回复**：支持一次性回复多条评论
- ✅ **结果验证**：自动截图确认回复成功
- 🛡️ **稳定可靠**：解决了官方脚本的输入框定位 bug

## 🚀 快速开始

### 安装依赖

```bash
npm install playwright
npx playwright install chromium
```

### 前置准备

1. **首次使用**需要手动登录抖音创作者中心：
   ```bash
   # 启动浏览器（会打开 Chrome 窗口）
   node src/manual-reply.mjs --profile ~/.hermes/chrome-profile --help
   
   # 在打开的 Chrome 窗口中登录 creator.douyin.com
   # 登录完成后关闭窗口，以后会自动复用登录态
   ```

2. **每次执行前**清理 Chrome 进程：
   ```bash
   taskkill //F //IM chrome.exe 2>/dev/null
   sleep 2
   rm -f ~/.hermes/chrome-profile/Singleton*
   ```

### 使用方法

#### 单条回复

```bash
node src/manual-reply.mjs \
  --profile ~/.hermes/chrome-profile \
  --user "目标用户名" \
  --reply "回复内容" \
  --video "视频关键词"
```

#### 批量回复

```bash
# 1. 先导出评论
node src/export-douyin-comments.mjs \
  --profile ~/.hermes/chrome-profile \
  "视频关键词"

# 2. 编辑回复计划（comments-output/auto-reply-plan.json）

# 3. 批量发送
node src/manual-reply.mjs \
  --profile ~/.hermes/chrome-profile \
  --plan comments-output/auto-reply-plan.json \
  --video "视频关键词"
```

## 📁 项目结构

```
douyin-comment-reply/
├── src/
│   ├── manual-reply.mjs          # 核心回复脚本
│   ├── export-douyin-comments.mjs # 评论导出脚本
│   ├── comment-workflow.mjs      # 评论工作流
│   ├── douyin-browser.mjs        # 浏览器控制
│   ├── cli-options.mjs           # 命令行参数
│   └── lib/
│       ├── reply-flow.mjs        # 回复流程（有 bug，已绕过）
│       ├── comment-ops.mjs       # 评论操作
│       ├── comment-page.mjs      # 页面操作
│       ├── works-panel.mjs       # 作品面板
│       ├── db-ops.mjs            # 数据库操作
│       ├── result-store.mjs      # 结果存储
│       └── common.mjs            # 通用工具
├── data/
│   └── douyin-creator.db         # SQLite 数据库
├── comments-output/
│   ├── unreplied-comments.json   # 未回复评论
│   ├── auto-reply-plan.json      # 回复计划
│   └── reply-comments-result.json # 回复结果
├── package.json
└── README.md
```

## ⚠️ 已知问题

### 官方 reply-flow.mjs 的 bug

**问题**：官方脚本用 `commentLocator.locator('div[contenteditable="true"]')` 找回复输入框，但回复输入框出现在评论容器外部，导致找到的是页面顶部的通用输入框。

**解决方案**：使用 `manual-reply.mjs`，它从评论文本出发，向上遍历找到正确的回复按钮，然后通过 contenteditable 数量变化定位回复输入框。

### 两个发送按钮

页面有两个"发送"按钮：
- Index 0：页面顶部（发新评论）
- Index 1：评论容器内（回复评论）

`manual-reply.mjs` 自动选择正确的按钮。

## 🔧 高级用法

### 自定义回复模板

编辑 `src/manual-reply.mjs` 中的模板库：

```javascript
const TEMPLATES = {
  praise: [
    '谢谢支持！关注故事坞进群，一起探索AI写作的无限可能！',
    // 添加更多模板...
  ],
  // 添加更多分类...
};
```

### 数据库操作

```bash
# 查看所有评论
sqlite3 data/douyin-creator.db "SELECT * FROM comments;"

# 查看未回复评论
sqlite3 data/douyin-creator.db "SELECT * FROM comments WHERE reply_count=0;"

# 标记评论为已回复
sqlite3 data/douyin-creator.db "UPDATE comments SET reply_count=1 WHERE username='目标用户名';"
```

## 📊 工作流程

```
┌─────────────────────────────────────────────────────────────┐
│                      完整工作流程                              │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  1. 清理 Chrome                                              │
│     taskkill //F //IM chrome.exe                             │
│     rm -f ~/.hermes/chrome-profile/Singleton*                │
│                         │                                   │
│                         ▼                                   │
│  2. 导出评论                                                  │
│     node src/export-douyin-comments.mjs "视频关键词"          │
│     → comments-output/unreplied-comments.json               │
│                         │                                   │
│                         ▼                                   │
│  3. 生成回复文案                                               │
│     根据评论内容选择模板                                       │
│     → comments-output/auto-reply-plan.json                  │
│                         │                                   │
│                         ▼                                   │
│  4. 发送回复                                                  │
│     node src/manual-reply.mjs --plan auto-reply-plan.json   │
│     → 页面显示"回复成功"                                      │
│                         │                                   │
│                         ▼                                   │
│  5. 验证结果                                                  │
│     截图 + 数据库更新                                         │
│     → ~/douyin_reply_final.png                              │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## 🛠️ 故障排除

### 问题1：Playwright 启动失败

**症状**：`TargetClosedError` 或 `Session closed`

**原因**：Chrome 进程残留，SingletonLock 文件未清理

**解决**：
```bash
taskkill //F //IM chrome.exe
sleep 2
rm -f ~/.hermes/chrome-profile/Singleton*
```

### 问题2：找不到回复按钮

**症状**：`reply button not found`

**原因**：目标评论不在当前视图，需要滚动

**解决**：`manual-reply.mjs` 会自动滚动到目标评论

### 问题3：发送按钮点错

**症状**：回复出现在错误位置

**原因**：页面有两个发送按钮

**解决**：`manual-reply.mjs` 自动选择正确的按钮（index 1）

## 📄 License

MIT
