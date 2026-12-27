/* ------------------------------------------------------------------ */
/*  WipeTracker Drops — Twitch-дропсы Rust                             */
/*                                                                     */
/*  Что делает модуль:                                                 */
/*   • следит за раундами и кампаниями Twitch Drops Rust (DropsDB +    */
/*     резервный SunkwiBOT/twitch-drops-api);                          */
/*   • держит кэш раундов, кампаний и деталей в server/data/;          */
/*   • хранит отметки «Забрано» по пользователям Telegram;             */
/*   • подтягивает цены FunPay на дропсы (кэш 10 минут).               */
/*                                                                     */
/*  Модуль не отдаёт HTTP сам: server/server.js сначала проверяет       */
/*  сессию и подписку/админа, затем вызывает методы сервиса.           */
/*                                                                     */
/*  Переменные окружения (все необязательные):                         */
/*    WT_DROPS_DATA_DIR=server/data                                    */
/*    WT_DROPS_STATE_FILE=server/data/drops-state.json                 */
/*    WT_DROPS_CLAIMS_FILE=server/data/drops-claims.json               */
/*    WT_FUNPAY_CACHE_FILE=server/data/funpay-cache.json               */
/*    WT_DROPS_POLL_MINUTES=5   (1..60)                                */
/*    WT_DROPS_POLL_MS=300000   (тонкая настройка для тестов)          */
/* ------------------------------------------------------------------ */

"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");

const DATA_DIR = path.resolve(
  process.env.WT_DROPS_DATA_DIR || path.join(__dirname, "data")
);
const STATE_PATH =
  process.env.WT_DROPS_STATE_FILE || path.join(DATA_DIR, "drops-state.json");
const CLAIMS_PATH =
  process.env.WT_DROPS_CLAIMS_FILE || path.join(DATA_DIR, "drops-claims.json");
const FUNPAY_CACHE_PATH =
  process.env.WT_FUNPAY_CACHE_FILE || path.join(DATA_DIR, "funpay-cache.json");

const APP_VERSION = "1.0.0";

const ROUNDS_URL = "https://dropsdb.com/internal/rust/rounds.json?platform=twitch";
const CAMPAIGNS_URL =
  "https://dropsdb.com/internal/twitch/games/rust/campaigns.json?current=true";
const roundDetailUrl = (n) =>
  `https://dropsdb.com/internal/rust/rounds/twitch/${encodeURIComponent(n)}.json`;
const FALLBACK_CAMPAIGNS_URL =
  "https://raw.githubusercontent.com/SunkwiBOT/twitch-drops-api/main/drops.json";

function envNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const POLL_MINUTES = Math.min(60, Math.max(1, Math.round(envNumber("WT_DROPS_POLL_MINUTES", 5))));
const POLL_MS = envNumber("WT_DROPS_POLL_MS", POLL_MINUTES * 60 * 1000);
const CHECK_COOLDOWN_MS = 20 * 1000;

let logger = (...args) => console.log(...args);
function log(...args) {
  try {
    logger(...args);
  } catch (err) {
    /* логгер не должен ронять сервис */
  }
}

/* ------------------------------------------------------------------ */
/*  Утилиты                                                            */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpError(status, code, message) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  return err;
}

function shortError(err) {
  const message = err && err.message ? err.message : String(err);
  return message.split("\n")[0].slice(0, 160);
}

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function normalizeStatus(status) {
  const s = String(status || "").toLowerCase();
  if (["live", "active", "ongoing", "started"].includes(s)) return "live";
  if (["upcoming", "scheduled", "soon", "announced"].includes(s)) return "upcoming";
  if (["ended", "finished", "expired", "completed"].includes(s)) return "ended";
  return s || "unknown";
}

function cleanText(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

async function fetchJson(url, timeout = 20000) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "WipeTracker/1.0 (+drops)",
    },
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} для ${url}`);
  return await response.json();
}

async function fetchJsonRetry(url, attempts = 2) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchJson(url);
    } catch (err) {
      lastError = err;
      if (i < attempts - 1) await sleep(1200);
    }
  }
  throw lastError;
}

async function writeAtomic(file, content) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, content, "utf8");
  await fsp.rename(tmp, file);
}

/* ------------------------------------------------------------------ */
/*  Состояние (общий кэш источников)                                   */
/* ------------------------------------------------------------------ */

function defaultState() {
  return {
    version: 1,
    seen: { rounds: {}, campaigns: {} },
    cache: { rounds: [], campaigns: [], details: {} },
    meta: {
      firstRunDone: false,
      lastCheck: 0,
      lastSuccess: 0,
      lastError: null,
      sourceGeneratedAt: 0,
      nextCheck: 0,
    },
  };
}

let state = defaultState();
let saveChain = Promise.resolve();

function mergeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    seen: {
      rounds: { ...((raw.seen && raw.seen.rounds) || {}) },
      campaigns: { ...((raw.seen && raw.seen.campaigns) || {}) },
    },
    cache: {
      rounds: Array.isArray(raw.cache && raw.cache.rounds) ? raw.cache.rounds : [],
      campaigns: Array.isArray(raw.cache && raw.cache.campaigns) ? raw.cache.campaigns : [],
      details: { ...((raw.cache && raw.cache.details) || {}) },
    },
    meta: { ...base.meta, ...(raw.meta || {}) },
  };
}

async function loadState() {
  try {
    const raw = JSON.parse(await fsp.readFile(STATE_PATH, "utf8"));
    state = mergeState(raw);
  } catch (err) {
    if (err.code !== "ENOENT") log("Drops: не удалось прочитать drops-state.json: " + shortError(err));
    state = defaultState();
  }
}

function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  saveChain = saveChain
    .then(() => writeAtomic(STATE_PATH, snapshot))
    .catch((err) => log("Drops: не удалось сохранить drops-state.json: " + shortError(err)));
  return saveChain;
}

/* ------------------------------------------------------------------ */
/*  Отметки «Забрано» (по пользователям Telegram)                      */
/* ------------------------------------------------------------------ */

let claimsStore = { version: 1, users: {} };
let claimsSaveChain = Promise.resolve();

async function loadClaims() {
  try {
    const raw = JSON.parse(await fsp.readFile(CLAIMS_PATH, "utf8"));
    claimsStore = {
      version: 1,
      users: raw && raw.users && typeof raw.users === "object" ? raw.users : {},
    };
  } catch (err) {
    if (err.code !== "ENOENT") log("Drops: не удалось прочитать drops-claims.json: " + shortError(err));
    claimsStore = { version: 1, users: {} };
  }
}

function saveClaims() {
  const snapshot = JSON.stringify(claimsStore, null, 2);
  claimsSaveChain = claimsSaveChain
    .then(() => writeAtomic(CLAIMS_PATH, snapshot))
    .catch((err) => log("Drops: не удалось сохранить drops-claims.json: " + shortError(err)));
  return claimsSaveChain;
}

function userClaims(userId) {
  const map = claimsStore.users[String(userId || "")];
  return map && typeof map === "object" ? map : {};
}

const VALID_KEY = /^(round|campaign):[A-Za-z0-9:_-]{1,120}$/;

function eventKeyExists(key) {
  if (!VALID_KEY.test(key)) return false;
  if (state.cache.rounds.some((round) => roundKey(round) === key)) return true;
  if ((state.cache.campaigns || []).some((campaign) => campaignKey(campaign) === key)) return true;
  return false;
}

function cleanItemId(value) {
  const id = String(value == null ? "" : value).trim();
  return id && id.length <= 160 ? id : "";
}

async function setClaim(userId, { key, itemId, claimed }) {
  await whenReady();
  const uid = String(userId || "");
  if (!uid) throw httpError(401, "unauthorized", "Нет пользователя");
  const eventKey = String(key || "");
  const id = cleanItemId(itemId);
  if (!VALID_KEY.test(eventKey) || !id) {
    throw httpError(400, "bad_request", "Некорректные параметры отметки");
  }
  if (!eventKeyExists(eventKey)) {
    throw httpError(404, "event_not_found", "Ивент не найден");
  }
  const users = claimsStore.users;
  let rec = users[uid] && typeof users[uid] === "object" ? users[uid] : null;
  if (claimed) {
    if (!rec) rec = users[uid] = {};
    if (!rec[eventKey] || typeof rec[eventKey] !== "object") rec[eventKey] = {};
    rec[eventKey][id] = Date.now();
  } else if (rec && rec[eventKey]) {
    delete rec[eventKey][id];
    if (!Object.keys(rec[eventKey]).length) delete rec[eventKey];
    if (!Object.keys(rec).length) delete users[uid];
  }
  await saveClaims();
  return rec && rec[eventKey] ? { ...rec[eventKey] } : {};
}

async function setClaims(userId, { key, itemIds, claimed }) {
  await whenReady();
  const uid = String(userId || "");
  if (!uid) throw httpError(401, "unauthorized", "Нет пользователя");
  const eventKey = String(key || "");
  if (!VALID_KEY.test(eventKey)) {
    throw httpError(400, "bad_request", "Некорректный ивент");
  }
  if (!eventKeyExists(eventKey)) {
    throw httpError(404, "event_not_found", "Ивент не найден");
  }
  const ids = Array.isArray(itemIds)
    ? Array.from(new Set(itemIds.map(cleanItemId).filter(Boolean))).slice(0, 500)
    : [];
  if (!ids.length) throw httpError(400, "bad_request", "Не переданы награды");

  const users = claimsStore.users;
  let rec = users[uid] && typeof users[uid] === "object" ? users[uid] : null;
  if (claimed) {
    if (!rec) rec = users[uid] = {};
    if (!rec[eventKey] || typeof rec[eventKey] !== "object") rec[eventKey] = {};
    const at = Date.now();
    for (const id of ids) rec[eventKey][id] = at;
  } else if (rec && rec[eventKey]) {
    for (const id of ids) delete rec[eventKey][id];
    if (!Object.keys(rec[eventKey]).length) delete rec[eventKey];
    if (!Object.keys(rec).length) delete users[uid];
  }
  await saveClaims();
  return rec && rec[eventKey] ? { ...rec[eventKey] } : {};
}

/* ------------------------------------------------------------------ */
/*  Нормализация данных источников                                     */
/* ------------------------------------------------------------------ */

function normalizeRound(raw) {
  const number = Number(raw.round_number ?? raw.roundNumber ?? 0);
  return {
    platform: String(raw.platform || "twitch"),
    number,
    name: cleanText(raw.name) || `Раунд ${number}`,
    subtitle: cleanText(raw.subtitle) || "",
    status: normalizeStatus(raw.status),
    startsAt: toMs(raw.starts_at),
    endsAt: toMs(raw.ends_at),
    image: raw.image_url || raw.main_image_url || "",
    skinsCount: Number(raw.skins_count ?? raw.skinsCount ?? 0) || 0,
    sourceUrl: raw.source_url || "https://twitch.facepunch.com/",
    generatedAt: toMs(raw.generated_at),
  };
}

function normalizeCampaign(raw) {
  const rewards = Array.isArray(raw.rewards)
    ? raw.rewards.map((reward) => ({
        id: String(reward.drop_id ?? reward.id ?? reward.name ?? ""),
        name: cleanText(reward.name) || "Награда",
        watchMinutes: Number(reward.required_minutes ?? 0) || 0,
        image: reward.image_url || "",
        startsAt: toMs(reward.starts_at),
        endsAt: toMs(reward.ends_at),
        steamItemId: reward.facepunch_item_id || null,
      }))
    : [];
  return {
    id: String(raw.id || ""),
    name: cleanText(raw.name) || "Twitch Drops",
    description: cleanText(raw.description),
    owner: cleanText(raw.owner),
    status: normalizeStatus(raw.status || raw.twitch_status),
    twitchStatus: cleanText(raw.twitch_status),
    startsAt: toMs(raw.starts_at),
    endsAt: toMs(raw.ends_at),
    image: raw.image_url || "",
    detailsUrl: raw.details_url || "https://www.twitch.tv/drops/campaigns",
    firstSeenAt: toMs(raw.first_seen_at),
    rewards,
    generatedAt: toMs(raw.generated_at),
  };
}

function normalizeRoundDetail(raw) {
  const rewards = Array.isArray(raw.rewards)
    ? raw.rewards.map((reward) => ({
        id: String(reward.id ?? reward.external_id ?? ""),
        externalId: reward.external_id ?? null,
        name: cleanText(reward.name) || "Награда",
        steamName: cleanText(reward.steam_name) || "",
        kind: cleanText(reward.kind) || "general",
        watchMinutes: Number(reward.watch_minutes ?? 0) || 0,
        image: reward.image_url || "",
        video: reward.video_url || "",
        claimedCount: Number(reward.claimed_count ?? 0) || 0,
        streamers: Array.isArray(reward.streamers)
          ? reward.streamers.map((s) => ({
              name: cleanText(s.name),
              url: s.channel_url || "",
              avatar: s.avatar_url || "",
            }))
          : [],
      }))
    : [];
  return {
    number: Number(raw.round_number ?? 0),
    name: cleanText(raw.name) || "",
    subtitle: cleanText(raw.subtitle) || "",
    status: normalizeStatus(raw.status),
    image: raw.main_image_url || "",
    startsAt: toMs(raw.starts_at),
    endsAt: toMs(raw.ends_at),
    sourceUrl: raw.source_url || "https://twitch.facepunch.com/",
    participants: Number(raw.participants ?? 0) || 0,
    rewards,
  };
}

/* ------------------------------------------------------------------ */
/*  Раунды, кампании и обновление                                      */
/* ------------------------------------------------------------------ */

function roundKey(round) {
  return `round:${round.platform}:${round.number}`;
}

function campaignKey(campaign) {
  return `campaign:${campaign.id}`;
}

// Настоящая Twitch-кампания Rust: у награды есть Facepunch item id или время просмотра.
// Отсекает чужие/неигровые кампании вроде награды «Rustmas 2026» без предмета.
function campaignIsRealDrop(campaign) {
  return (campaign.rewards || []).some(
    (reward) => Number(reward.steamItemId) > 0 || Number(reward.watchMinutes) > 0
  );
}

// Кампания-дубль раунда: те же награды (по Facepunch item id) или почти те же даты и число наград.
function campaignDuplicatesRound(campaign, rounds) {
  const rewardIds = new Set(
    (campaign.rewards || [])
      .map((reward) => Number(reward.steamItemId))
      .filter((id) => Number.isFinite(id) && id > 0)
      .map(String)
  );
  if (rewardIds.size) {
    for (const round of rounds || []) {
      const cached = state.cache.details[roundKey(round)];
      const items = (cached && cached.data && cached.data.rewards) || [];
      const ids = items.map((reward) => String(reward.externalId ?? "")).filter(Boolean);
      if (!ids.length) continue;
      const overlap = ids.filter((id) => rewardIds.has(id)).length;
      if (overlap >= 1 && overlap >= Math.min(ids.length, rewardIds.size)) return true;
    }
  }
  return (rounds || []).some((round) => {
    if (!round.startsAt || !round.endsAt || !campaign.startsAt || !campaign.endsAt) return false;
    const nearStart = Math.abs(round.startsAt - campaign.startsAt) < 2 * 60 * 60 * 1000;
    const nearEnd = Math.abs(round.endsAt - campaign.endsAt) < 2 * 60 * 60 * 1000;
    const skins = Number(round.skinsCount) || 0;
    return nearStart && nearEnd && skins > 0 && skins === (campaign.rewards || []).length;
  });
}

function activeCampaigns(rounds) {
  return (state.cache.campaigns || [])
    .filter(campaignIsRealDrop)
    .filter((campaign) => !campaignDuplicatesRound(campaign, rounds || state.cache.rounds));
}

async function fallbackCampaigns() {
  const json = await fetchJson(FALLBACK_CAMPAIGNS_URL, 25000);
  const games = Array.isArray(json.games) ? json.games : [];
  const rust = games.find(
    (game) => String(game.gameId) === "263490" || /^rust$/i.test(game.gameDisplayName || "")
  );
  if (!rust) return { campaigns: [], generated_at: json.refreshedAt };
  return {
    generated_at: json.refreshedAt,
    campaigns: (rust.rewards || []).map((campaign) => ({
      id: campaign.id,
      name: campaign.name,
      description: campaign.description,
      owner: campaign.owner && campaign.owner.name,
      status: String(campaign.status || "").toLowerCase(),
      twitch_status: campaign.status,
      image_url: campaign.imageURL,
      details_url: campaign.detailsURL || "https://www.twitch.tv/drops/campaigns",
      starts_at: campaign.startAt,
      ends_at: campaign.endAt,
      first_seen_at: campaign.firstSeenAt,
      rewards: (campaign.timeBasedDrops || []).map((drop) => {
        const benefit =
          (drop.benefitEdges && drop.benefitEdges[0] && drop.benefitEdges[0].benefit) || {};
        return {
          drop_id: drop.id,
          name: benefit.name || drop.name,
          required_minutes: drop.requiredMinutesWatched || 0,
          image_url: benefit.imageAssetURL,
          starts_at: drop.startAt,
          ends_at: drop.endAt,
        };
      }),
    })),
  };
}

let refreshing = null;
let refreshTimer = null;
let lastRefreshStartedAt = 0;

async function doRefresh() {
  const startedAt = Date.now();
  state.meta.lastCheck = startedAt;
  const errors = [];

  const [roundsResult, campaignsResult] = await Promise.allSettled([
    fetchJsonRetry(ROUNDS_URL),
    fetchJsonRetry(CAMPAIGNS_URL),
  ]);

  let roundsPayload = null;
  if (roundsResult.status === "fulfilled") {
    roundsPayload = roundsResult.value;
  } else {
    errors.push("лента раундов: " + shortError(roundsResult.reason));
  }

  let campaignsPayload = null;
  if (campaignsResult.status === "fulfilled") {
    campaignsPayload = campaignsResult.value;
  } else {
    errors.push("кампании Twitch: " + shortError(campaignsResult.reason));
    try {
      campaignsPayload = await fallbackCampaigns();
    } catch (err) {
      errors.push("резервный источник: " + shortError(err));
    }
  }

  const now = Date.now();

  /* --- раунды --- */
  let rounds = state.cache.rounds;
  if (roundsPayload && Array.isArray(roundsPayload.rounds)) {
    rounds = roundsPayload.rounds.map(normalizeRound).filter((r) => r.number > 0);
    state.cache.rounds = rounds;
    state.meta.sourceGeneratedAt =
      toMs(roundsPayload.generated_at) || state.meta.sourceGeneratedAt;

    for (const round of rounds) {
      const key = roundKey(round);
      const known = state.seen.rounds[key];
      if (!known) {
        state.seen.rounds[key] = { firstSeen: now, status: round.status };
      } else {
        known.status = round.status;
      }
    }
  }

  /* --- кампании --- */
  if (campaignsPayload && Array.isArray(campaignsPayload.campaigns)) {
    const campaigns = campaignsPayload.campaigns
      .map(normalizeCampaign)
      .filter((c) => c.id && (c.status === "live" || c.status === "upcoming"))
      .filter(campaignIsRealDrop)
      .filter((c) => !campaignDuplicatesRound(c, rounds));
    state.cache.campaigns = campaigns;
    state.meta.sourceGeneratedAt =
      toMs(campaignsPayload.generated_at) || state.meta.sourceGeneratedAt;

    for (const campaign of campaigns) {
      const key = campaignKey(campaign);
      const known = state.seen.campaigns[key];
      if (!known) {
        state.seen.campaigns[key] = { firstSeen: now, status: campaign.status };
      } else {
        known.status = campaign.status;
      }
    }
  }

  /* --- детали активных раундов --- */
  const liveRounds = rounds.filter((r) => r.status === "live");
  for (const round of liveRounds.slice(0, 3)) {
    try {
      await getRoundDetails(round, { force: true });
    } catch (err) {
      log("Drops: детали активного раунда недоступны: " + shortError(err));
    }
  }

  const gotAnyData = Boolean(roundsPayload || campaignsPayload);
  if (gotAnyData) state.meta.firstRunDone = true;
  if (gotAnyData) state.meta.lastSuccess = now;
  state.meta.lastError = errors.length ? errors.join("; ") : null;
  await saveState();

  log(
    `Drops: обновлено за ${Date.now() - startedAt} мс — раундов ${state.cache.rounds.length}, ` +
      `кампаний ${state.cache.campaigns.length}` +
      (errors.length ? ` (ошибки: ${errors.join("; ")})` : "")
  );

  return { errors };
}

async function refresh() {
  if (refreshing) return refreshing;
  lastRefreshStartedAt = Date.now();
  refreshing = doRefresh()
    .catch((err) => {
      state.meta.lastError = shortError(err);
      log("Drops: ошибка обновления: " + shortError(err));
      return { errors: [shortError(err)] };
    })
    .finally(() => {
      refreshing = null;
      scheduleRefresh();
    });
  return refreshing;
}

function pollIntervalMs() {
  return POLL_MS;
}

function scheduleRefresh(delay) {
  clearTimeout(refreshTimer);
  const wait = delay ?? pollIntervalMs();
  state.meta.nextCheck = Date.now() + wait;
  refreshTimer = setTimeout(() => {
    void refresh();
  }, wait);
  if (refreshTimer.unref) refreshTimer.unref();
}

/** Ручная проверка с кнопки «Проверить сейчас»: без спама источника. */
async function checkNow() {
  if (refreshing) {
    await refreshing;
    return;
  }
  if (Date.now() - lastRefreshStartedAt < CHECK_COOLDOWN_MS) return;
  await refresh();
}

async function getRoundDetails(round, { force = false } = {}) {
  const key = roundKey(round);
  const cached = state.cache.details[key];
  const ttl = round.status === "live" ? 8 * 60 * 1000 : 30 * 24 * 3600 * 1000;
  if (!force && cached && cached.data && Date.now() - cached.fetchedAt < ttl) {
    return cached.data;
  }
  const raw = await fetchJson(roundDetailUrl(round.number));
  const data = normalizeRoundDetail(raw);
  if (!data.name) data.name = round.name;
  if (!data.image) data.image = round.image;
  state.cache.details[key] = { fetchedAt: Date.now(), data };
  await saveState();
  return data;
}

/* ------------------------------------------------------------------ */
/*  FunPay: цены на Twitch-дропы Rust                                  */
/* ------------------------------------------------------------------ */

const FUNPAY_SECTION_ID = "1747";
const FUNPAY_SECTION_URL = `https://funpay.com/lots/${FUNPAY_SECTION_ID}/`;
const FUNPAY_TTL = 10 * 60 * 1000;
const FUNPAY_COOLDOWN = 60 * 1000;
const FUNPAY_MAX_ITEMS = 60;
const FUNPAY_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
};

let funpayIndex = { at: 0, offers: [] };
let funpayLoading = null;
let funpayCooldownUntil = 0;

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&#x([0-9a-f]+);/gi, (raw, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch (err) {
        return raw;
      }
    })
    .replace(/&#(\d+);/g, (raw, dec) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch (err) {
        return raw;
      }
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function normalizeFunpayText(value) {
  return (
    " " +
    String(value || "")
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/[^a-z0-9а-я]+/g, " ")
      .replace(/\s+/g, " ")
      .trim() +
    " "
  );
}

function parseFunpayOffers(html) {
  const offers = [];
  const seen = new Set();
  const cardRe =
    /<a href="https:\/\/funpay\.com\/lots\/offer\?id=(\d+)"[^>]*class="tc-item[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  let match;
  while ((match = cardRe.exec(html))) {
    const id = match[1];
    if (seen.has(id)) continue;
    const body = match[2];
    const titleMatch = body.match(/class="tc-desc-text">([\s\S]*?)<\/div>/);
    if (!titleMatch) continue;
    const title = cleanText(decodeHtmlEntities(titleMatch[1].replace(/<[^>]*>/g, " ")));
    if (!title) continue;

    let price = 0;
    const visible = body.match(
      /class="tc-price"[^>]*data-s="([\d.]+)"[^>]*>\s*<div>([^<]*)</
    );
    if (visible) {
      const shown = Number(String(visible[2]).replace(/[\s\u00a0]/g, "").replace(",", "."));
      price = Number.isFinite(shown)
        ? Math.round(shown * 100) / 100
        : Math.round(Number(visible[1]) * 100) / 100;
    } else {
      const raw = body.match(/class="tc-price"[^>]*data-s="([\d.]+)"/);
      if (raw) price = Math.round(Number(raw[1]) * 100) / 100;
    }
    if (!Number.isFinite(price) || price <= 0) continue;

    seen.add(id);
    offers.push({ id, title, price, norm: normalizeFunpayText(title) });
  }
  return offers;
}

async function loadFunpayCache() {
  try {
    const raw = JSON.parse(await fsp.readFile(FUNPAY_CACHE_PATH, "utf8"));
    const at = Number(raw && raw.at) || 0;
    const offers = Array.isArray(raw && raw.offers)
      ? raw.offers
          .map((row) => {
            if (!Array.isArray(row)) return null;
            const [id, title, price] = row;
            if (!id || !title || !Number.isFinite(Number(price))) return null;
            return {
              id: String(id),
              title: String(title),
              price: Number(price),
              norm: normalizeFunpayText(title),
            };
          })
          .filter(Boolean)
      : [];
    if (at && offers.length) funpayIndex = { at, offers };
  } catch (err) {
    if (err.code !== "ENOENT") log("FunPay: не удалось прочитать кэш: " + shortError(err));
  }
}

async function saveFunpayCache() {
  try {
    const payload = {
      at: funpayIndex.at,
      offers: funpayIndex.offers.map((offer) => [offer.id, offer.title, offer.price]),
    };
    await writeAtomic(FUNPAY_CACHE_PATH, JSON.stringify(payload));
  } catch (err) {
    log("FunPay: не удалось сохранить кэш: " + shortError(err));
  }
}

async function refreshFunpayIndex({ force = false } = {}) {
  if (funpayLoading) return funpayLoading;
  const now = Date.now();
  if (!force && funpayIndex.offers.length && now - funpayIndex.at < FUNPAY_TTL) {
    return funpayIndex;
  }
  if (now < funpayCooldownUntil) return funpayIndex;

  funpayLoading = (async () => {
    try {
      const response = await fetch(FUNPAY_SECTION_URL, {
        headers: FUNPAY_HEADERS,
        signal: AbortSignal.timeout(25000),
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const html = await response.text();
      const offers = parseFunpayOffers(html);
      if (offers.length < 50) throw new Error("неожиданный формат страницы");
      funpayIndex = { at: Date.now(), offers };
      funpayCooldownUntil = 0;
      log(`FunPay: обновлено предложений — ${offers.length}`);
      void saveFunpayCache();
    } catch (err) {
      log("FunPay: не удалось обновить цены: " + shortError(err));
      funpayCooldownUntil =
        Date.now() + (err && err.status === 429 ? 2 * 60 * 1000 : FUNPAY_COOLDOWN);
    } finally {
      funpayLoading = null;
    }
    return funpayIndex;
  })();
  return funpayLoading;
}

function funpayMatchItem(item) {
  if (!funpayIndex.offers.length) return null;
  const steam = cleanText(item && item.steamName);
  const name = cleanText(item && item.name);
  const terms = [];
  if (steam) terms.push(steam);
  if (name && name.toLowerCase() !== steam.toLowerCase()) terms.push(name);

  let best = null;
  for (const term of terms) {
    const tokens = normalizeFunpayText(term)
      .trim()
      .split(" ")
      .filter((token) => token.length >= 2);
    if (!tokens.length) continue;
    for (const offer of funpayIndex.offers) {
      if (!tokens.every((token) => offer.norm.includes(` ${token} `))) continue;
      if (
        !best ||
        offer.price < best.price ||
        (offer.price === best.price && String(offer.id) < String(best.id))
      ) {
        best = offer;
      }
    }
  }
  if (!best) return null;
  return {
    found: true,
    price: best.price,
    url: `https://funpay.com/lots/offer?id=${best.id}`,
    title: best.title,
  };
}

function funpayMatchRound(number) {
  const target = Number(number);
  if (!Number.isFinite(target) || target <= 0 || !funpayIndex.offers.length) return null;
  const needle = String(Math.round(target));
  const isRoundWord = (word) => /^(round|раунд)/.test(word);
  let best = null;
  for (const offer of funpayIndex.offers) {
    const tokens = offer.norm.trim().split(" ");
    let fits = false;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] !== needle) continue;
      const prev = tokens[i - 1] || "";
      const next = tokens[i + 1] || "";
      const next2 = tokens[i + 2] || "";
      const prev2 = tokens[i - 2] || "";
      if (
        isRoundWord(prev) ||
        isRoundWord(next) ||
        (next === "й" && isRoundWord(next2)) ||
        (prev === "й" && isRoundWord(prev2))
      ) {
        fits = true;
        break;
      }
    }
    if (!fits) continue;
    if (
      !best ||
      offer.price < best.price ||
      (offer.price === best.price && String(offer.id) < String(best.id))
    ) {
      best = offer;
    }
  }
  if (!best) return null;
  return {
    found: true,
    price: best.price,
    url: `https://funpay.com/lots/offer?id=${best.id}`,
    title: best.title,
  };
}

async function funpayPrices(body) {
  const rawItems = Array.isArray(body && body.items) ? body.items.slice(0, FUNPAY_MAX_ITEMS) : [];
  const roundNumber = Number(body && body.roundNumber) || 0;
  const index = await refreshFunpayIndex();
  if (!index.offers.length) {
    return {
      ok: false,
      updatedAt: index.at || 0,
      items: [],
      round: null,
    };
  }
  const items = rawItems.map((item) => {
    const result = funpayMatchItem({
      name: String((item && item.name) || "").slice(0, 160),
      steamName: String((item && item.steamName) || "").slice(0, 160),
    });
    return result || { found: false, url: FUNPAY_SECTION_URL };
  });
  const round = roundNumber > 0 ? funpayMatchRound(roundNumber) : null;
  return {
    ok: true,
    updatedAt: index.at,
    stale: Date.now() - index.at > FUNPAY_TTL,
    items,
    round: round || { found: false },
  };
}

/* ------------------------------------------------------------------ */
/*  Публичное состояние для пользователя                               */
/* ------------------------------------------------------------------ */

async function publicState(userId) {
  await whenReady();
  const details = state.cache.details;
  const claims = userClaims(userId);
  const rounds = state.cache.rounds.map((round) => {
    const key = roundKey(round);
    const detail = details[key] && details[key].data;
    const seen = state.seen.rounds[key];
    const map = claims[key] || {};
    return {
      ...round,
      key,
      firstSeenAt: (seen && seen.firstSeen) || 0,
      claimedCount: Object.keys(map).length,
      totalRewards: (detail && detail.rewards.length) || round.skinsCount || 0,
      detailFetched: Boolean(detail),
    };
  });
  const campaigns = activeCampaigns(state.cache.rounds).map((campaign) => {
    const key = campaignKey(campaign);
    const map = claims[key] || {};
    return {
      ...campaign,
      key,
      claimedCount: Object.keys(map).length,
      rewards: campaign.rewards.map((reward) => ({
        ...reward,
        claimed: Boolean(map[reward.id]),
      })),
    };
  });

  const claimedTotal = Object.values(claims).reduce(
    (sum, map) => sum + (map && typeof map === "object" ? Object.keys(map).length : 0),
    0
  );

  return {
    app: {
      version: APP_VERSION,
      name: "WipeTracker Drops",
    },
    settings: { pollMinutes: POLL_MINUTES },
    meta: {
      lastCheck: state.meta.lastCheck || 0,
      lastSuccess: state.meta.lastSuccess || 0,
      lastError: state.meta.lastError || null,
      sourceGeneratedAt: state.meta.sourceGeneratedAt || 0,
      nextCheck: state.meta.nextCheck || 0,
      firstRunDone: Boolean(state.meta.firstRunDone),
    },
    rounds,
    campaigns,
    claimed: claims,
    stats: {
      liveRounds: rounds.filter((round) => round.status === "live").length,
      liveCampaigns: campaigns.filter((campaign) => campaign.status === "live").length,
      upcoming:
        rounds.filter((round) => round.status === "upcoming").length +
        campaigns.filter((campaign) => campaign.status === "upcoming").length,
      totalRounds: rounds.length,
      claimedTotal,
    },
  };
}

async function getRoundDetail(platform, number, userId) {
  await whenReady();
  const round = state.cache.rounds.find(
    (item) => item.platform === platform && item.number === Number(number)
  );
  if (!round) throw httpError(404, "round_not_found", "Раунд не найден");
  const key = roundKey(round);
  const claimed = userClaims(userId)[key] || {};
  try {
    const detail = await getRoundDetails(round, { force: false });
    return {
      round: { ...round, key, status: detail.status || round.status },
      detail,
      claimed: { ...claimed },
    };
  } catch (err) {
    const cached = state.cache.details[key];
    if (cached && cached.data) {
      return {
        round: { ...round, key },
        detail: cached.data,
        claimed: { ...claimed },
        stale: true,
      };
    }
    throw httpError(502, "source_unavailable", "Источник деталей раунда недоступен: " + shortError(err));
  }
}

/* ------------------------------------------------------------------ */
/*  Запуск                                                             */
/* ------------------------------------------------------------------ */

let started = false;
let readyPromise = null;

async function initDrops() {
  await fsp.mkdir(DATA_DIR, { recursive: true }).catch(() => {});
  await Promise.allSettled([loadState(), loadClaims(), loadFunpayCache()]);
  if (!state.meta.lastSuccess) {
    await refresh();
  } else {
    void refresh();
  }
  void refreshFunpayIndex();
}

/** Ждём загрузку кэша и первое обновление, чтобы API не отдавал полупустое состояние. */
async function whenReady() {
  if (readyPromise) await readyPromise;
}

function start(options = {}) {
  if (options.log) logger = options.log;
  if (started) return readyPromise || Promise.resolve();
  started = true;
  readyPromise = initDrops().catch((err) => {
    log("Drops: ошибка запуска: " + shortError(err));
  });
  return readyPromise;
}

function stop() {
  clearTimeout(refreshTimer);
  refreshTimer = null;
  started = false;
  readyPromise = null;
}

module.exports = {
  start,
  stop,
  publicState,
  getRoundDetail,
  setClaim,
  setClaims,
  checkNow,
  funpayPrices,
  refresh,
  whenReady,
  paths: {
    dataDir: DATA_DIR,
    state: STATE_PATH,
    claims: CLAIMS_PATH,
    funpayCache: FUNPAY_CACHE_PATH,
  },
};
