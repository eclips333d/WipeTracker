#!/usr/bin/env node
/* ------------------------------------------------------------------ */
/*  WipeTracker — бэкенд: проверка подписки и выдача данных            */
/*                                                                     */
/*  Что делает:                                                        */
/*   • проверяет Telegram WebApp initData (подпись токеном бота);      */
/*   • выдаёт сессию (HMAC-токен) на 7 дней;                           */
/*   • отдаёт данные серверов ТОЛЬКО подписчикам и администраторам;    */
/*   • может раздавать и сам сайт из public/ (тогда всё на одном       */
/*     origin — удобно для VPS).                                       */
/*                                                                     */
/*  Запуск:  node server/server.js                                     */
/*  Переменные окружения (все необязательные):                         */
/*    PORT=8787  HOST=127.0.0.1                                        */
/*    TELEGRAM_BOT_TOKEN=... (иначе читается из bot/.token)            */
/*    WT_DATA_FILE=server/data/servers.json                            */
/*    WT_SUBS_FILE=bot/data/subscriptions.json                         */
/*    WT_WIPE_SUBS_FILE=bot/data/wipe-subs.json                        */
/*    WT_ADMINS_FILE=bot/admins.json                                   */
/*    WT_ADMIN_IDS_FILE=bot/data/admin-ids.json                        */
/*    WT_PUBLIC_DIR=public                                             */
/*    WT_SESSION_SECRET=... (иначе генерируется в server/data/)        */
/*    WT_DROPS_DATA_DIR=server/data  (кэш дропсов, отметки, FunPay)    */
/*    WT_DROPS_POLL_MINUTES=5                                          */
/*                                                                     */
/*  API:                                                               */
/*    POST /api/auth  { initData }  -> { token, user, access }         */
/*    GET  /api/me    (Bearer)      -> { user, access }                */
/*    GET  /api/data  (Bearer)      -> данные серверов (JSON)          */
/*    GET  /api/notify (Bearer)     -> { servers: [id, ...] }          */
/*    POST /api/notify (Bearer) { serverId } -> вкл/выкл оповещение    */
/*    GET  /api/drops (Bearer)      -> { ok, state } — дропсы Twitch   */
/*    POST /api/drops/check (Bearer)-> обновить дропсы сейчас          */
/*    GET  /api/drops/round/:platform/:number (Bearer) -> детали       */
/*    POST /api/drops/claims      (Bearer) { key, itemId, claimed }    */
/*    POST /api/drops/claims-many (Bearer) { key, itemIds, claimed }   */
/*    POST /api/drops/funpay      (Bearer) { roundNumber, items }      */
/*    GET  /api/health                                                 */
/* ------------------------------------------------------------------ */

"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const drops = require("./drops");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

const TOKEN_FILE = process.env.WT_BOT_TOKEN_FILE || path.join(ROOT, "bot", ".token");
const SUBS_FILE = process.env.WT_SUBS_FILE || path.join(ROOT, "bot", "data", "subscriptions.json");
const WIPE_SUBS_FILE = process.env.WT_WIPE_SUBS_FILE || path.join(ROOT, "bot", "data", "wipe-subs.json");
const ADMINS_FILE = process.env.WT_ADMINS_FILE || path.join(ROOT, "bot", "admins.json");
const ADMIN_IDS_FILE = process.env.WT_ADMIN_IDS_FILE || path.join(ROOT, "bot", "data", "admin-ids.json");
const DATA_FILE = process.env.WT_DATA_FILE || path.join(__dirname, "data", "servers.json");
const PUBLIC_DIR = path.resolve(process.env.WT_PUBLIC_DIR || path.join(ROOT, "public"));
const SECRET_FILE = process.env.WT_SESSION_SECRET_FILE || path.join(__dirname, "data", "session-secret");

const SESSION_TTL = 7 * 24 * 60 * 60; // 7 дней
const MAX_INIT_AGE = 24 * 60 * 60; // initData не старше 24 часов
const MAX_BODY = 32 * 1024;

const log = (...args) => console.log(`[${new Date().toLocaleTimeString("ru-RU")}]`, ...args);

/* ------------------------------------------------------------------ */
/*  Конфигурация                                                       */
/* ------------------------------------------------------------------ */

function readBotToken() {
  if (process.env.TELEGRAM_BOT_TOKEN) return String(process.env.TELEGRAM_BOT_TOKEN).trim();
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").replace(/^\uFEFF/, "").trim();
  } catch (err) {
    return "";
  }
}

const BOT_TOKEN = readBotToken();
if (!BOT_TOKEN) {
  console.error("Не найден токен бота. Нужен bot/.token или переменная TELEGRAM_BOT_TOKEN.");
  process.exit(1);
}

function loadSessionSecret() {
  if (process.env.WT_SESSION_SECRET) return String(process.env.WT_SESSION_SECRET);
  try {
    const saved = fs.readFileSync(SECRET_FILE, "utf8").trim();
    if (saved.length >= 32) return saved;
  } catch (err) {
    /* секрета ещё нет — создадим */
  }
  const secret = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
    fs.writeFileSync(SECRET_FILE, secret, "utf8");
  } catch (err) {
    log("Не удалось сохранить session-secret:", err.message);
  }
  return secret;
}

const SESSION_SECRET = loadSessionSecret();

/* ------------------------------------------------------------------ */
/*  Чтение данных о подписках и админах (файлы бота)                   */
/* ------------------------------------------------------------------ */

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    return fallback;
  }
}

function loadSubscriptions() {
  const parsed = readJson(SUBS_FILE, { users: {} });
  return parsed && parsed.users && typeof parsed.users === "object" ? parsed.users : {};
}

function loadAdmins() {
  const parsed = readJson(ADMINS_FILE, {});
  const usernames = Array.isArray(parsed.usernames)
    ? parsed.usernames.map((u) => String(u).replace(/^@/, "").trim().toLowerCase()).filter(Boolean)
    : [];
  const ids = Array.isArray(parsed.ids) ? parsed.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
  return { usernames, ids };
}

function loadBoundAdminIds() {
  const arr = readJson(ADMIN_IDS_FILE, []);
  return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
}

/** Доступ пользователя: админам — всегда, подписчикам — пока не истёк срок. */
function getAccess(user) {
  if (!user || !user.id) {
    return { active: false, isAdmin: false, subscriptionActive: false, expiresAt: 0, expiredAt: 0 };
  }
  const id = Number(user.id);
  const username = String(user.username || "").toLowerCase();
  const admins = loadAdmins();
  const isAdmin =
    admins.ids.includes(id) ||
    loadBoundAdminIds().includes(id) ||
    Boolean(username && admins.usernames.includes(username));

  const subs = loadSubscriptions();
  const record = subs[String(id)] || null;
  const until = record ? Number(record.expiresAt) || 0 : 0;
  const subscriptionActive = until > Date.now();

  return {
    active: isAdmin || subscriptionActive,
    isAdmin,
    subscriptionActive,
    expiresAt: subscriptionActive ? until : 0,
    expiredAt: !subscriptionActive && until > 0 ? until : 0
  };
}

/* ------------------------------------------------------------------ */
/*  Проверка Telegram WebApp initData                                  */
/* ------------------------------------------------------------------ */

function verifyInitData(initData) {
  let params;
  try {
    params = new URLSearchParams(String(initData || ""));
  } catch (err) {
    return { error: "invalid_init_data" };
  }
  const hash = params.get("hash") || "";
  if (!/^[0-9a-f]{64}$/i.test(hash)) return { error: "invalid_init_data" };

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");

  // secret_key = HMAC_SHA256(key="WebAppData", data=bot_token)
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const computed = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const a = Buffer.from(computed, "hex");
  let b;
  try {
    b = Buffer.from(hash, "hex");
  } catch (err) {
    return { error: "invalid_init_data" };
  }
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { error: "invalid_init_data" };

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate) return { error: "invalid_init_data" };
  if (Math.floor(Date.now() / 1000) - authDate > MAX_INIT_AGE) return { error: "init_data_expired" };

  let user = null;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch (err) {
    user = null;
  }
  if (!user || !user.id) return { error: "invalid_init_data" };

  return { user, authDate, startParam: params.get("start_param") || null };
}

/* ------------------------------------------------------------------ */
/*  Сессии (HMAC-токены)                                               */
/* ------------------------------------------------------------------ */

function signToken(user) {
  const payload = {
    uid: Number(user.id),
    uname: user.username || null,
    fn: user.first_name || null,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(parts[0]).digest("base64url");
  const a = Buffer.from(expected);
  const b = Buffer.from(parts[1]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!payload || !payload.uid || !payload.exp) return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

function tokenUser(payload) {
  return { id: Number(payload.uid), username: payload.uname || null, first_name: payload.fn || null };
}

/* ------------------------------------------------------------------ */
/*  Данные серверов (кэш по mtime)                                     */
/* ------------------------------------------------------------------ */

let dataCache = { mtimeMs: 0, buf: null, json: null };

function loadDataBuffer() {
  const stat = fs.statSync(DATA_FILE);
  if (!dataCache.buf || dataCache.mtimeMs !== stat.mtimeMs) {
    const buf = fs.readFileSync(DATA_FILE);
    let json = null;
    try {
      json = JSON.parse(buf.toString("utf8"));
    } catch (err) {
      json = null;
    }
    dataCache = { mtimeMs: stat.mtimeMs, buf, json };
  }
  return dataCache.buf;
}

function loadDataJson() {
  const stat = fs.statSync(DATA_FILE);
  if (!dataCache.json || dataCache.mtimeMs !== stat.mtimeMs) {
    loadDataBuffer();
  }
  return dataCache.json;
}

function findServerById(serverId) {
  const data = loadDataJson();
  if (!data) return null;
  const all = [...(data.official || []), ...(data.modded || [])];
  return all.find((s) => s.id === serverId) || null;
}

/* ------------------------------------------------------------------ */
/*  Подписки на оповещения о вайпах (общий файл с ботом)               */
/* ------------------------------------------------------------------ */

function loadWipeSubs() {
  const parsed = readJson(WIPE_SUBS_FILE, { users: {} });
  if (parsed && typeof parsed === "object" && parsed.users && typeof parsed.users === "object") return parsed;
  return { users: {} };
}

function saveWipeSubs(store) {
  fs.mkdirSync(path.dirname(WIPE_SUBS_FILE), { recursive: true });
  const tmp = `${WIPE_SUBS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
  fs.renameSync(tmp, WIPE_SUBS_FILE);
}

/* ------------------------------------------------------------------ */
/*  HTTP-утилиты                                                       */
/* ------------------------------------------------------------------ */

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400"
  };
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders()
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function bearerToken(req) {
  const header = String(req.headers.authorization || "");
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function publicUser(user) {
  return {
    id: Number(user.id),
    username: user.username || null,
    firstName: user.first_name || user.firstName || null
  };
}

/* ------------------------------------------------------------------ */
/*  API                                                                */
/* ------------------------------------------------------------------ */

async function handleAuth(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "bad_request" });
  }
  const verified = verifyInitData(body && body.initData);
  if (verified.error) {
    return sendJson(res, 401, { ok: false, error: verified.error });
  }
  const user = verified.user;
  const access = getAccess(user);
  const token = signToken(user);

  log(
    `auth: user ${user.id} (${user.username ? "@" + user.username : "—"}) — ` +
      (access.isAdmin ? "админ" : access.subscriptionActive ? "подписка активна" : "без подписки")
  );
  return sendJson(res, 200, { ok: true, token, user: publicUser(user), access });
}

function handleMe(req, res) {
  const payload = verifyToken(bearerToken(req));
  if (!payload) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  const user = tokenUser(payload);
  const access = getAccess(user);
  return sendJson(res, 200, { ok: true, user: publicUser(user), access });
}

function handleData(req, res) {
  const payload = verifyToken(bearerToken(req));
  if (!payload) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  const user = tokenUser(payload);
  const access = getAccess(user);
  if (!access.active) {
    return sendJson(res, 403, { ok: false, error: "subscription_required", access, user: publicUser(user) });
  }
  let buf;
  try {
    buf = loadDataBuffer();
  } catch (err) {
    log("Не удалось прочитать данные:", err.message);
    return sendJson(res, 500, { ok: false, error: "data_unavailable" });
  }
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders()
  });
  res.end(buf);
}

async function handleNotify(req, res, method) {
  const payload = verifyToken(bearerToken(req));
  if (!payload) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  const user = tokenUser(payload);
  const access = getAccess(user);
  if (!access.active) {
    return sendJson(res, 403, { ok: false, error: "subscription_required", access });
  }
  const key = String(user.id);
  const store = loadWipeSubs();
  store.users = store.users && typeof store.users === "object" ? store.users : {};

  if (method === "GET") {
    const rec = store.users[key];
    return sendJson(res, 200, { ok: true, servers: rec && rec.servers ? Object.keys(rec.servers) : [] });
  }

  // POST { serverId } — переключает оповещение о вайпе выбранного сервера
  let body;
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "bad_request" });
  }
  const serverId = String((body && body.serverId) || "").trim();
  if (!serverId) return sendJson(res, 400, { ok: false, error: "server_id_required" });
  const server = findServerById(serverId);
  if (!server) return sendJson(res, 404, { ok: false, error: "server_not_found" });

  const rec = store.users[key] || { servers: {} };
  rec.servers = rec.servers && typeof rec.servers === "object" ? rec.servers : {};
  let subscribed;
  if (rec.servers[serverId]) {
    delete rec.servers[serverId];
    subscribed = false;
  } else {
    const nextWipe = Number(server.nextWipe) || 0;
    rec.servers[serverId] = {
      addedAt: new Date().toISOString(),
      // если вайп уже прошёл (данные могли запаздывать) — не шлём уведомление задним числом
      lastNotifiedFor: nextWipe && nextWipe <= Date.now() ? nextWipe : 0
    };
    subscribed = true;
  }
  store.users[key] = rec;
  try {
    saveWipeSubs(store);
  } catch (err) {
    log("Не удалось сохранить wipe-subs.json:", err.message);
    return sendJson(res, 500, { ok: false, error: "storage_error" });
  }
  log(
    `оповещение: user ${user.id} (${user.username ? "@" + user.username : "—"}) ${subscribed ? "включил" : "отключил"} «${server.name}»`
  );
  return sendJson(res, 200, { ok: true, subscribed, servers: Object.keys(rec.servers) });
}

/* ------------------------------------------------------------------ */
/*  Дропсы Twitch: доступ только подписчикам и админам                 */
/* ------------------------------------------------------------------ */

function requireAccess(req, res) {
  const payload = verifyToken(bearerToken(req));
  if (!payload) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return null;
  }
  const user = tokenUser(payload);
  const access = getAccess(user);
  if (!access.active) {
    sendJson(res, 403, {
      ok: false,
      error: "subscription_required",
      access,
      user: publicUser(user)
    });
    return null;
  }
  return { user, access };
}

async function readJsonBody(req) {
  try {
    return JSON.parse((await readBody(req)) || "{}");
  } catch (err) {
    return null;
  }
}

function handleDropsError(res, err) {
  const status = Number(err && err.status) || 500;
  if (status >= 500) log("Drops: ошибка запроса:", err && err.message ? err.message : err);
  return sendJson(res, status, {
    ok: false,
    error: (err && err.code) || "drops_error",
    message: (err && err.message) || "Не удалось выполнить запрос"
  });
}

async function handleDropsState(req, res) {
  const auth = requireAccess(req, res);
  if (!auth) return;
  return sendJson(res, 200, { ok: true, state: await drops.publicState(auth.user.id) });
}

async function handleDropsCheck(req, res) {
  const auth = requireAccess(req, res);
  if (!auth) return;
  await drops.checkNow();
  return sendJson(res, 200, { ok: true, state: await drops.publicState(auth.user.id) });
}

async function handleDropsRound(req, res, platform, number) {
  const auth = requireAccess(req, res);
  if (!auth) return;
  try {
    const data = await drops.getRoundDetail(platform, Number(number), auth.user.id);
    return sendJson(res, 200, { ok: true, ...data });
  } catch (err) {
    return handleDropsError(res, err);
  }
}

async function handleDropsClaim(req, res, many) {
  const auth = requireAccess(req, res);
  if (!auth) return;
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { ok: false, error: "bad_request" });
  try {
    const map = many
      ? await drops.setClaims(auth.user.id, {
          key: body.key,
          itemIds: body.itemIds,
          claimed: Boolean(body.claimed)
        })
      : await drops.setClaim(auth.user.id, {
          key: body.key,
          itemId: body.itemId,
          claimed: Boolean(body.claimed)
        });
    return sendJson(res, 200, { ok: true, key: String(body.key || ""), claimed: map });
  } catch (err) {
    return handleDropsError(res, err);
  }
}

async function handleDropsFunpay(req, res) {
  const auth = requireAccess(req, res);
  if (!auth) return;
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { ok: false, error: "bad_request" });
  try {
    return sendJson(res, 200, await drops.funpayPrices(body));
  } catch (err) {
    log("Drops: FunPay недоступен:", err && err.message ? err.message : err);
    return sendJson(res, 502, { ok: false, error: "funpay_unavailable" });
  }
}

/* ------------------------------------------------------------------ */
/*  Статика (public/)                                                  */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2"
};

function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    return res.end();
  }
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (err) {
    res.writeHead(400);
    return res.end("Bad request");
  }
  if (rel === "/" || rel === "") rel = "/index.html";
  const filePath = path.resolve(PUBLIC_DIR, "." + rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders()
    };
    res.writeHead(200, headers);
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(filePath).on("error", () => res.destroy()).pipe(res);
  });
}

/* ------------------------------------------------------------------ */
/*  Сервер                                                             */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const method = (req.method || "GET").toUpperCase();
  let pathname = "/";
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch (err) {
    pathname = "/";
  }

  try {
    if (method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      return res.end();
    }
    if (pathname === "/api/health" && method === "GET") {
      return sendJson(res, 200, { ok: true, service: "wipetracker-api", time: new Date().toISOString() });
    }
    if (pathname === "/api/auth" && method === "POST") return handleAuth(req, res);
    if (pathname === "/api/me" && method === "GET") return handleMe(req, res);
    if (pathname === "/api/data" && method === "GET") return handleData(req, res);
    if (pathname === "/api/notify" && (method === "GET" || method === "POST")) return handleNotify(req, res, method);

    if (pathname === "/api/drops" && method === "GET") return handleDropsState(req, res);
    if (pathname === "/api/drops/check" && method === "POST") return handleDropsCheck(req, res);
    if (pathname === "/api/drops/funpay" && method === "POST") return handleDropsFunpay(req, res);
    if (pathname === "/api/drops/claims" && method === "POST") return handleDropsClaim(req, res, false);
    if (pathname === "/api/drops/claims-many" && method === "POST") return handleDropsClaim(req, res, true);
    const dropsRound = pathname.match(/^\/api\/drops\/round\/([a-z0-9_-]+)\/(\d+)$/i);
    if (dropsRound && method === "GET") return handleDropsRound(req, res, dropsRound[1].toLowerCase(), dropsRound[2]);

    if (pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "not_found" });
    return serveStatic(req, res, pathname);
  } catch (err) {
    log("Ошибка запроса:", err.message);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal_error" });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  const dataOk = fs.existsSync(DATA_FILE);
  log(`WipeTracker backend запущен: http://${HOST}:${PORT}`);
  log(`Данные: ${DATA_FILE} ${dataOk ? "(ok)" : "(НЕ НАЙДЕНЫ)"}`);
  log(`Подписки: ${SUBS_FILE}; оповещения: ${WIPE_SUBS_FILE}; админы: ${ADMINS_FILE}; статика: ${PUBLIC_DIR}`);
  log(`Дропсы: кэш ${drops.paths.state}; отметки ${drops.paths.claims}; FunPay ${drops.paths.funpayCache}`);
  drops.start({ log }).catch((err) => log("Drops: ошибка запуска:", err && err.message ? err.message : err));
});
