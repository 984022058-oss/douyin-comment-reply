// 最简 Express 测试，与 server.mjs 一致但只有 ping
import express from "express";
const app = express();
app.get("/api/ping", (req, res) => res.json({ ok: true }));
app.listen(8787, () => console.log("LISTEN OK"));