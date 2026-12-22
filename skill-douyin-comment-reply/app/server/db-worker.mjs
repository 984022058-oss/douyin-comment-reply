#!/usr/bin/env node
/**
 * DB 统计查询 worker（隔离进程）
 * 父进程 fork 调用，IPC 传入 query id，子进程查 DB 并通过 IPC 返回结果
 * 即使 SQLite 卡死也只影响此子进程，不影响主进程（status/ping 等端点照常响应）
 */

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DB 文件：优先读 DB_PATH 环境变量（server.mjs fork 时传入），默认 runtime/ 新目录
// （旧 data/douyin-creator.db 被沙箱 safe-delete 钩子锁住，readonly 打开也会受限）
const DB_FILE = process.env.DB_PATH || path.join(__dirname, "..", "data", "runtime-20260902-1446", "douyin-creator.db");

function queryDb() {
  if (!fs.existsSync(DB_FILE)) {
    return { total: 0, unreplied: 0, replied: 0 };
  }
  const db = new Database(DB_FILE, { readonly: true, timeout: 1500 });
  try {
    const total = db.prepare("SELECT COUNT(*) AS c FROM comments").get().c;
    const unreplied = db.prepare("SELECT COUNT(*) AS c FROM comments WHERE reply_count < 1").get().c;
    const replied = db.prepare("SELECT COUNT(*) AS c FROM comments WHERE reply_count >= 1").get().c;
    return { total, unreplied, replied };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function queryComments(limit = 500) {
  if (!fs.existsSync(DB_FILE)) {
    return [];
  }
  const db = new Database(DB_FILE, { readonly: true, timeout: 1500 });
  try {
    return db
      .prepare(
        "SELECT id, work_title, username, comment_text, reply_message, reply_count FROM comments ORDER BY id DESC LIMIT ?"
      )
      .all(Math.min(Math.max(Number(limit) || 500, 1), 5000));
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

process.on("message", (msg) => {
  if (msg && msg.type === "query") {
    try {
      const result = queryDb();
      process.send({ type: "result", id: msg.id, ok: true, db: result });
    } catch (err) {
      process.send({
        type: "result",
        id: msg.id,
        ok: false,
        error: String(err?.message ?? err)
      });
    }
  } else if (msg && msg.type === "query-comments") {
    try {
      const comments = queryComments(msg.limit);
      process.send({ type: "result", id: msg.id, ok: true, comments });
    } catch (err) {
      process.send({
        type: "result",
        id: msg.id,
        ok: false,
        error: String(err?.message ?? err)
      });
    }
  } else if (msg && msg.type === "shutdown") {
    process.exit(0);
  }
});