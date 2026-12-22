# 抖音评论区自动回复（引流版）· 技能包

本目录是一个**符合 SkillHub / SkillPay 上架规范**的技能交付包，封装了「抖音创作者中心评论区自动回复」自动化系统。

## 目录结构
```
skill-douyin-comment-reply/
├── SKILL.md          # 技能定义（SkillHub 标准格式：元数据 + 触发 + 流程 + 依赖）
├── manifest.json     # skillpay 上架元数据（slug / 价格 / 触发词 / 交付物）
├── 售卖简介.md        # 上架售卖文案（核心功能 / 场景 / 亮点 / 使用说明）
├── README.md         # 本文件（总览）
├── app/              # 可运行源码（部署用，详见 app/部署说明.md）
│   ├── server.mjs    # Web 面板入口（端口 8799）
│   ├── server/       # 轮询 / 登录 / 抓取脚本
│   ├── src/          # 核心逻辑（评论导出 / 回复流程 / 数据库）
│   ├── public/       # 面板前端
│   ├── install.bat   # 一键安装依赖 + Chromium
│   └── 启动面板.bat
└── assets/
    └── preview.png   # 技能预览图（一图流使用说明）
```

## 上架 SkillPay 步骤
1. 将本目录整体打包为 ZIP（根目录名即技能名 `skill-douyin-comment-reply`）。
2. 在 SkillHub 后台「发布 Pay Skill」上传 ZIP，系统解析 `SKILL.md` 与 `manifest.json`。
3. 填写展示标题、价格（参考 `manifest.json` 的 `recommendPriceCNY`）、适用场景。
4. 提交三线安全审核，通过后自动获得面向所有 Agent 的收费能力。

## 本地部署（买家视角）
详见 `app/部署说明.md`：双击 `install.bat` → 扫码登录 → 启动面板 → 开启轮询。

## 授权
MIT —— 可自由使用、修改与分发。
