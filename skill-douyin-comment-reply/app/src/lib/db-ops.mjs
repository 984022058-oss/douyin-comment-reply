import { getDb } from "./db.mjs";

/**
 * 批量写入评论到数据库。
 * - export 场景：reply_message 为 null，已存在的行保持不变（INSERT OR IGNORE）
 * - reply 场景：传入 reply_message，仅更新 reply_message 字段，comment_time 不受影响
 *
 * @param {string} workTitle - 作品标题
 * @param {Array<{username: string, commentText: string, replyMessage?: string|null, commentTime?: string|null}>} comments
 */
export function upsertComments(workTitle, comments) {
  if (!workTitle || !Array.isArray(comments) || comments.length === 0) {
    return;
  }

  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);

  const insertIgnore = db.prepare(`
    INSERT OR IGNORE INTO comments (work_title, username, comment_text, reply_message, comment_time)
    VALUES (?, ?, ?, ?, ?)
  `);

  const updateReply = db.prepare(`
    UPDATE comments SET reply_message = ?
    WHERE work_title = ? AND username = ? AND comment_text = ?
  `);

  const runBatch = db.transaction((rows) => {
    for (const row of rows) {
      const { username, commentText, replyMessage, commentTime } = row;
      if (!username || !commentText) {
        continue;
      }

      const effectiveTime = commentTime || today;

      if (replyMessage != null) {
        // 先确保行存在，再更新 reply_message（避免 INSERT OR REPLACE 覆盖 comment_time）
        insertIgnore.run(workTitle, username, commentText, null, effectiveTime);
        updateReply.run(replyMessage, workTitle, username, commentText);
      } else {
        insertIgnore.run(workTitle, username, commentText, null, effectiveTime);
      }
    }
  });

  runBatch(comments);
}

/**
 * 批量查询指定作品下各「用户」是否已被回复。
 * 去重粒度 = (work_title, username)：同一用户在同一作品只回复一次（固定邀请话术无需逐条回复），
 * 从根本上杜绝「同一用户被回 2-3 次」的重复骚扰。
 * 返回 Map，key 为 username，value 为该用户在该作品下的最大 reply_count。
 *
 * @param {string} workTitle
 * @param {Array<{username: string}>} comments
 * @returns {Map<string, number>}
 */
export function getReplyCountMap(workTitle, comments) {
  if (!workTitle || !Array.isArray(comments) || comments.length === 0) {
    return new Map();
  }

  const db = getDb();
  const stmt = db.prepare(`
    SELECT username, MAX(reply_count) AS max_count FROM comments
    WHERE work_title = ? AND username = ?
    GROUP BY username
  `);

  const result = new Map();
  for (const { username } of comments) {
    if (!username) continue;
    const row = stmt.get(workTitle, username);
    result.set(username, row?.max_count ?? 0);
  }
  return result;
}

/**
 * 批量查询一组用户名的历史评论（跨所有作品），不含回复内容。
 * 返回 Map，key 为 username，value 为 [{date, text, work}] 按时间倒序。
 *
 * @param {string[]} usernames
 * @returns {Map<string, Array<{date: string, text: string, work: string}>>}
 */
export function getUserHistoryMap(usernames) {
  if (!Array.isArray(usernames) || usernames.length === 0) {
    return new Map();
  }

  const db = getDb();
  const unique = [...new Set(usernames.filter(Boolean))];
  const placeholders = unique.map(() => "?").join(",");

  const rows = db
    .prepare(
      `
    SELECT username, comment_text, comment_time, work_title
    FROM comments
    WHERE username IN (${placeholders})
    ORDER BY comment_time DESC, id DESC
  `
    )
    .all(...unique);

  const result = new Map();
  for (const row of rows) {
    if (!result.has(row.username)) {
      result.set(row.username, []);
    }
    result.get(row.username).push({
      date: row.comment_time,
      text: row.comment_text
    });
  }

  return result;
}

/**
 * 将指定用户在该作品下的所有评论标记为已回复（reply_count 置为至少 1）。
 * 去重粒度 = (work_title, username)：一次回复即覆盖该用户在该作品下的全部评论行，
 * 避免「同一用户多条评论各自计次」导致的重复回复。
 *
 * @param {string} workTitle
 * @param {string} username
 * @returns {number} 实际更新的行数（0 表示未匹配到库中记录）
 */
export function incrementReplyCount(workTitle, username, commentText) {
  if (!workTitle || !username) {
    return 0;
  }
  const db = getDb();
  const info = db
    .prepare(
      `
    UPDATE comments SET reply_count = MAX(reply_count, 1)
    WHERE work_title = ? AND username = ?
  `
    )
    .run(workTitle, username);
  return info.changes ?? 0;
}

/**
 * 重置指定用户在该作品下的回复计数为 0（DB 对账用）。
 * 场景：评论出现在页面「未回复」筛选列表（抖音认为未回复），但 DB 却标记 reply_count>=1 ——
 * 说明是历史发送验证缺陷导致的误标（点击发送即计成功，实际未发出）。
 * 以抖音页面为准：重置该用户全部评论计数，让该用户能被重新导出、重新回复。
 *
 * @param {string} workTitle
 * @param {string} username
 * @returns {number} 实际更新的行数（0 表示未匹配到库中记录）
 */
export function resetReplyCount(workTitle, username, commentText) {
  if (!workTitle || !username) {
    return 0;
  }
  const db = getDb();
  const info = db
    .prepare(
      `
    UPDATE comments SET reply_count = 0
    WHERE work_title = ? AND username = ?
  `
    )
    .run(workTitle, username);
  return info.changes ?? 0;
}
