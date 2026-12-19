#!/usr/bin/env node
/* ------------------------------------------------------------------ */
/*  WipeTracker — обновление данных о серверах                         */
/*                                                                     */
/*  Источники:                                                         */
/*   • RustyWipe (списки организаций): имя, тип (Official / Modded),   */
/*     расписание (Weekly / Biweekly / Monthly), группа, регион,       */
/*     точные даты последнего и следующего вайпа, онлайн.              */
/*   • Rustalyzer (публичные страницы /org/... и API /api/server/{id}):*/
/*     seed, размер карты, адрес подключения, монументы, доп. данные.  */
/*   • RustMaps API: превью карты, ссылка на карту, список монументов. */
/*   • RustyWipe /server/{slug}: команда client.connect.               */
/*                                                                     */
/*  Следующий вайп: берём дату RustyWipe, если она в будущем; иначе    */
/*  считаем сами (weekly +7д, biweekly +14д, monthly — forced wipe     */
/*  в первый четверг месяца, 19:00 UTC).                               */
/*                                                                     */
/*  Запуск:  node scripts/update-data.js                               */
/*  Требования: Node.js 18+ (только стандартная библиотека).           */
/*  Кэш: .cache/ (можно удалить; --refresh игнорирует кэш).            */
/* ------------------------------------------------------------------ */

"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const zlib = require("zlib");

const ROOT = path.resolve(__dirname, "..");
const CACHE = path.join(ROOT, ".cache");
const OUT_FILE = path.join(ROOT, "public", "servers-data.js");
const MAPS_DIR = path.join(ROOT, "public", "img", "maps");
const usedThumbIds = new Set();
const REFRESH = process.argv.includes("--refresh");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/* ------------------------------------------------------------------ */
/*  Организации и сети                                                 */
/* ------------------------------------------------------------------ */

// Списки серверов и расписание (RustyWipe)
const RW_ORGS = [
  { slug: "rustafied-com", network: "rustafied", kind: "official" },
  { slug: "rustoria-co", network: "rustoria", kind: "official" },
  { slug: "rusty-moose", network: "rusty-moose", kind: "official" },
  { slug: "rusticated-com", network: "rusticated", kind: "official" },
  { slug: "rustopia-gg", network: "rustopia", kind: "official" },
  { slug: "facepunch", network: "facepunch", kind: "official" },
  { slug: "magic-rust", network: "magic-rust", kind: "modded" },
  { slug: "mirage-rust", network: "mirage-rust", kind: "modded" }
];

// Те же сети на Rustalyzer (для карт, seed, connect)
const RZ_ORGS = [
  { slug: "rustafied", network: "rustafied" },
  { slug: "rustoria", network: "rustoria" },
  { slug: "rusty-moose", network: "rusty-moose" },
  { slug: "rusticated", network: "rusticated" },
  { slug: "rustopia", network: "rustopia" },
  { slug: "magicrust", network: "magic-rust" }
];

const NETWORKS = {
  rustafied: { name: "Rustafied", official: true },
  rustoria: { name: "Rustoria", official: true },
  "rusty-moose": { name: "Rusty Moose", official: true },
  rusticated: { name: "Rusticated", official: true },
  rustopia: { name: "Rustopia", official: true },
  facepunch: { name: "Facepunch", official: true },
  "magic-rust": { name: "Magic Rust", official: false },
  "mirage-rust": { name: "Mirage Rust", official: false }
};

const NETWORK_ORDER = [
  "rustafied",
  "rustoria",
  "rusty-moose",
  "rusticated",
  "rustopia",
  "facepunch",
  "magic-rust",
  "mirage-rust"
];

/* ------------------------------------------------------------------ */
/*  HTTP + кэш                                                         */
/* ------------------------------------------------------------------ */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function cacheFile(...parts) {
  return path.join(CACHE, ...parts);
}

function readCache(file, maxAgeMs) {
  if (REFRESH) return null;
  try {
    const stat = fs.statSync(file);
    if (maxAgeMs && Date.now() - stat.mtimeMs > maxAgeMs) return null;
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    return null;
  }
}

function writeCache(file, text) {
  try {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, text);
  } catch (err) {
    /* кэш — не критично */
  }
}

function httpGet(url, options = {}) {
  const timeout = options.timeout || 20000;
  const attempts = options.attempts || 3;

  return new Promise((resolve, reject) => {
    let attempt = 0;

    const tryOnce = () => {
      attempt++;
      const req = https.get(
        url,
        {
          headers: {
            "User-Agent": UA,
            Accept: "application/json, text/html;q=0.9, */*;q=0.8",
            "Accept-Encoding": "gzip, deflate, br",
            "Accept-Language": "ru,en;q=0.9",
            ...(options.headers || {})
          }
        },
        (res) => {
          const status = res.statusCode || 0;

          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            const next = new URL(res.headers.location, url).toString();
            httpGet(next, { ...options, attempts: Math.max(1, attempts - attempt + 1) }).then(resolve, reject);
            return;
          }

          let stream = res;
          const enc = res.headers["content-encoding"];
          if (enc === "gzip") stream = res.pipe(zlib.createGunzip());
          else if (enc === "br") stream = res.pipe(zlib.createBrotliDecompress());
          else if (enc === "deflate") stream = res.pipe(zlib.createInflate());

          const chunks = [];
          let done = false;

          const finish = (err) => {
            if (done) return;
            done = true;
            if (err || status < 200 || status >= 300) {
              const message = err ? err.message : `HTTP ${status}`;
              if (attempt < attempts) {
                setTimeout(tryOnce, 600 * attempt);
              } else {
                reject(new Error(`${message} (${url})`));
              }
              return;
            }
            resolve(Buffer.concat(chunks));
          };

          stream.on("data", (c) => chunks.push(c));
          stream.on("end", () => finish(null));
          stream.on("error", (e) => finish(e));
          res.on("error", (e) => finish(e));
        }
      );

      req.setTimeout(timeout, () => req.destroy(new Error("timeout")));
      req.on("error", (err) => {
        if (attempt < attempts) {
          setTimeout(tryOnce, 800 * attempt);
        } else {
          reject(err);
        }
      });
    };

    tryOnce();
  });
}

async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;

  async function run() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

/* ------------------------------------------------------------------ */
/*  Даты и расписание вайпов                                           */
/* ------------------------------------------------------------------ */

/** Первый четверг месяца в 19:00 UTC — время forced wipe. */
function forcedWipeUtc(year, month) {
  const first = new Date(Date.UTC(year, month, 1));
  const weekday = first.getUTCDay(); // 0 = Sun, 4 = Thu
  const day = 1 + ((4 - weekday + 7) % 7);
  return Date.UTC(year, month, day, 19, 0, 0);
}

/** Ближайший forced wipe строго после ts. */
function nextForcedAfter(ts) {
  const d = new Date(ts);
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth();
  let f = forcedWipeUtc(year, month);
  if (f <= ts) {
    month++;
    if (month > 11) {
      month = 0;
      year++;
    }
    f = forcedWipeUtc(year, month);
  }
  return f;
}

/** Если дата попадает на день forced wipe — вайп идёт в 19:00 UTC. */
function snapToForced(ts) {
  const d = new Date(ts);
  const f = forcedWipeUtc(d.getUTCFullYear(), d.getUTCMonth());
  const fd = new Date(f);
  if (
    fd.getUTCFullYear() === d.getUTCFullYear() &&
    fd.getUTCMonth() === d.getUTCMonth() &&
    fd.getUTCDate() === d.getUTCDate()
  ) {
    return f;
  }
  return ts;
}

/**
 * Следующий вайп по типу сервера и последнему вайпу.
 * weekly  — +7 дней, biweekly — +14 дней, monthly — только forced wipe.
 * Любой официальный сервер также вайпает в forced wipe.
 */
function computeNextWipe(lastMs, type, nowMs) {
  if (!Number.isFinite(lastMs)) return null;
  const nextForced = nextForcedAfter(nowMs);

  if (type === "monthly") return nextForced;
  if (type !== "weekly" && type !== "biweekly" && type !== "semiweekly") return nextForced;

  const step = (type === "biweekly" ? 14 : type === "semiweekly" ? 3.5 : 7) * DAY;
  let k = Math.floor((nowMs - lastMs) / step) + 1;
  if (k < 1) k = 1;
  let candidate = snapToForced(lastMs + k * step);
  if (candidate >= nextForced) return nextForced;
  return candidate;
}

/* ------------------------------------------------------------------ */
/*  Разбор HTML RustyWipe                                              */
/* ------------------------------------------------------------------ */

function decodeEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'");
}

function parseUtcAttr(s) {
  if (!s) return null;
  const v = decodeEntities(s).trim();
  // "2026-12-18T22:01:29.0000000+00:00" → корректный ISO
  const iso = v
    .replace(/(\.\d{3})\d+/, "$1")
    .replace(/([+-]\d\d):(\d\d)$/, "$1$2")
    .replace(/([+-]\d\d)$/, "$1:00");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function parseRustyWipeOrg(html) {
  const parts = html.split('<li class="server">').slice(1);
  const rows = [];

  for (const raw of parts) {
    const slugM = raw.match(/href="\/server\/([^"]+)"/);
    const nameM = raw.match(/<a href="\/server\/[^"]+">\s*<span>([\s\S]*?)<\/span>\s*<ul class="tags">/);
    if (!slugM || !nameM) continue;

    const name = decodeEntities(nameM[1]).replace(/\s+/g, " ").trim();
    const tagsBlock = (raw.match(/<ul class="tags">([\s\S]*?)<\/ul>/) || [])[1] || "";
    const tags = [];
    const reTag = /<li(?:\s+title='([^']*)')?[^>]*>([\s\S]*?)<\/li>/g;
    let tm;
    while ((tm = reTag.exec(tagsBlock))) {
      tags.push({
        title: tm[1] ? decodeEntities(tm[1]) : null,
        value: decodeEntities(tm[2]).replace(/\s+/g, " ").trim()
      });
    }
    const getTag = (title) => (tags.find((t) => t.title === title) || {}).value || null;
    const typeTag = (tags.find((t) => !t.title) || {}).value || null;

    let lastWipe = null;
    let nextWipe = null;
    const divRe = /<div data-utc="([^"]*)">\s*<span>(LAST WIPE|NEXT WIPE)<\/span>\s*<span>([\s\S]*?)<\/span>\s*<\/div>/g;
    let dm;
    while ((dm = divRe.exec(raw))) {
      const ms = parseUtcAttr(dm[1]);
      if (dm[2] === "LAST WIPE") lastWipe = ms;
      else nextWipe = ms;
    }

    const cur = raw.match(/class="currentPlayers">(\d+)</);
    const max = raw.match(/class="maxPlayers">(\d+)</);

    rows.push({
      slug: slugM[1],
      name,
      typeTag,
      cadenceRaw: getTag("Wipe Schedule"),
      rateRaw: getTag("Gather Rate"),
      groupRaw: getTag("Group Limit"),
      regionRaw: getTag("Region"),
      extras: tags.filter((t) => t.title === "Extras").map((t) => t.value),
      lastWipe,
      nextWipe,
      players: cur ? Number(cur[1]) : 0,
      maxPlayers: max ? Number(max[1]) : 0
    });
  }

  return rows;
}

async function loadRustyWipeOrg(org) {
  const file = cacheFile("rustywipe", `${org.slug}.html`);
  let html = readCache(file, 2 * HOUR);
  if (!html) {
    const buf = await httpGet(`https://rustywipe.com/organization/${org.slug}`, {
      timeout: 45000,
      attempts: 3,
      headers: { Accept: "text/html,application/xhtml+xml" }
    });
    html = buf.toString("utf8");
    writeCache(file, html);
  }
  return parseRustyWipeOrg(html).map((r) => ({ ...r, org: org.slug, network: org.network, kind: org.kind }));
}

async function loadRustyWipeConnect(slug) {
  const file = cacheFile("rw-servers", `${slug}.json`);
  const cached = readCache(file, 7 * DAY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (parsed.connect) return parsed.connect;
    } catch (err) {
      /* перекачаем */
    }
  }
  try {
    const buf = await httpGet(`https://rustywipe.com/server/${slug}`, {
      timeout: 14000,
      attempts: 1,
      headers: { Accept: "text/html,application/xhtml+xml" }
    });
    const html = buf.toString("utf8");
    const m = html.match(/client\.connect\s+([0-9a-z.\-]+:\d+)/i);
    const connect = m ? m[1] : null;
    // Кэшируем только успешные ответы, чтобы при сбое сети повторить позже.
    if (connect) writeCache(file, JSON.stringify({ connect, at: new Date().toISOString() }));
    return connect;
  } catch (err) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Rustalyzer: списки серверов, детали, карты                         */
/* ------------------------------------------------------------------ */

async function loadRzOrgServers(org) {
  const file = cacheFile("orgs", `${org.slug}.html`);
  let html = readCache(file, 12 * HOUR);
  if (!html) {
    const buf = await httpGet(`https://www.rustalyzer.com/org/${org.slug}`, { timeout: 45000, attempts: 2 });
    html = buf.toString("utf8");
    writeCache(file, html);
  }

  const clean = html.replace(/\\\//g, "/");
  const map = new Map();
  const re = /"name":"((?:[^"\\]|\\.)*)","url":"https:\/\/www\.rustalyzer\.com\/server\/(-?\d+)"/g;
  let m;
  while ((m = re.exec(clean))) {
    let name = m[1];
    try {
      name = JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`);
    } catch (err) {
      /* оставляем как есть */
    }
    if (!map.has(m[2])) map.set(m[2], name);
  }

  return [...map].map(([id, pageName]) => ({
    id,
    pageName,
    network: org.network,
    slug: org.slug
  }));
}

async function loadServerDetail(id) {
  const file = cacheFile("servers", `${id}.json`);
  const cached = readCache(file, 45 * 60 * 1000);
  if (cached) {
    try {
      return JSON.parse(cached).server;
    } catch (err) {
      /* перекачаем */
    }
  }
  const buf = await httpGet(`https://www.rustalyzer.com/api/server/${id}`, {
    timeout: 25000,
    attempts: 3,
    headers: { Accept: "application/json" }
  });
  const text = buf.toString("utf8");
  const parsed = JSON.parse(text);
  if (!parsed || !parsed.server) throw new Error("unexpected server response");
  writeCache(file, text);
  return parsed.server;
}

async function loadServerMap(id) {
  const file = cacheFile("maps", `${id}.json`);
  const cached = readCache(file, 45 * 60 * 1000);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (err) {
      /* перекачаем */
    }
  }
  try {
    const buf = await httpGet(`https://www.rustalyzer.com/api/server/map/${id}`, {
      timeout: 20000,
      attempts: 2,
      headers: { Accept: "application/json" }
    });
    const text = buf.toString("utf8");
    const parsed = JSON.parse(text);
    writeCache(file, text);
    return parsed;
  } catch (err) {
    return null;
  }
}

async function loadRustmaps(size, seed) {
  const file = cacheFile("rustmaps", `${size}_${seed}.json`);
  const cached = readCache(file, 7 * DAY);
  if (cached) {
    try {
      return JSON.parse(cached).data;
    } catch (err) {
      /* перекачаем */
    }
  }
  try {
    const buf = await httpGet(`https://api.rustmaps.com/internal/v1/maps/${size}/${seed}?staging=false`, {
      timeout: 20000,
      attempts: 2,
      headers: {
        Accept: "application/json",
        Origin: "https://rustmaps.com",
        Referer: "https://rustmaps.com/"
      }
    });
    const text = buf.toString("utf8");
    const parsed = JSON.parse(text);
    if (!parsed || !parsed.data || !parsed.data.id) return null;
    writeCache(file, text);
    return parsed.data;
  } catch (err) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Нормализация                                                       */
/* ------------------------------------------------------------------ */

function normName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[–—−]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\s*([|()\-])\s*/g, "$1")
    .trim();
}

function parseBool(v) {
  return v === true || v === 1 || v === "1";
}

function tagNamesOf(s) {
  const names = new Set();
  for (const t of s.servertags || []) {
    if (t && t.name) names.add(String(t.name).toLowerCase());
  }
  return [...names];
}

function cadenceToType(raw) {
  const v = String(raw || "").toLowerCase();
  if (!v) return null;
  if (v.includes("biweekly") || v.includes("bi-weekly") || v.includes("two week")) return "biweekly";
  if (v.includes("twice") || v.includes("semi")) return "semiweekly";
  if (v.includes("weekly")) return "weekly";
  if (v.includes("monthly") || v.includes("month")) return "monthly";
  return null;
}

function regionFromRustyWipe(raw) {
  const v = String(raw || "").toLowerCase();
  if (!v) return "OTHER";
  if (v.includes("europe") || v === "eu") return "EU";
  if (v.includes("north america") || v === "us" || v === "na") return "NA";
  if (v.includes("south america") || v === "sa" || v.includes("brazil")) return "SA";
  if (v.includes("asia") || v === "asia" || v === "sea") return "AS";
  if (v.includes("oceania") || v.includes("australia") || v === "au") return "OC";
  if (v.includes("middle east")) return "ME";
  if (v.includes("africa")) return "AF";
  return "OTHER";
}

function regionFromRustalyzer(s) {
  const raw = String(s.continent || "").trim();
  const map = {
    EU: "EU",
    NA: "NA",
    AS: "AS",
    Asia: "AS",
    "East Asia": "AS",
    OC: "OC",
    AU: "OC",
    SA: "SA",
    ME: "ME",
    AF: "AF"
  };
  if (map[raw]) return map[raw];
  return "OTHER";
}

function parseGroup(raw) {
  const v = String(raw || "").trim();
  const lower = v.toLowerCase();
  if (!v || lower.includes("no limit") || lower.includes("без лимита")) return { limit: null, label: "без лимита" };
  const max = lower.match(/(?:max|до)\s*(\d+)/);
  if (max) return { limit: Number(max[1]), label: `до ${max[1]}` };
  const n = lower.match(/^(\d+)$/);
  if (n) return { limit: Number(n[1]), label: `до ${n[1]}` };
  if (lower.includes("solo/duo/trio")) return { limit: 3, label: "соло / дуо / трио" };
  if (lower.includes("solo/duo")) return { limit: 2, label: "соло / дуо" };
  if (lower.includes("trio")) return { limit: 3, label: "трио" };
  if (lower.includes("duo")) return { limit: 2, label: "дуо" };
  if (lower.includes("quad")) return { limit: 4, label: "квад" };
  if (lower.includes("squad")) return { limit: 4, label: "сквад" };
  if (lower.includes("solo")) return { limit: 1, label: "соло" };
  return { limit: null, label: v };
}

function parseGroupFromRz(s) {
  const gl = Number(s.group_limit);
  if (Number.isFinite(gl) && gl > 0) {
    if (gl >= 50) return { limit: null, label: "без лимита" };
    return { limit: gl, label: `до ${gl}` };
  }
  return null;
}

function parseRateValue(raw, name) {
  const src = `${raw || ""} ${name || ""}`;
  const m = src.match(/(\d+(?:[.,]\d+)?)\s*(?:x|х|×)/i) || src.match(/(?:x|х|×)\s*(\d+(?:[.,]\d+)?)/i);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

const JUNK_NAME =
  /(aimtrain|rtg\b|creative|development|testing|\bhub\b|sandbox|bedwars|scrims|map preview|legacy rust|battlefield|ffa\b|arcane magic)/i;

const LARGE_MONUMENT_SKIP = /^(Lake|Oasis|Cave|Ruin|Water Well|Swamp|Ice Lake|Iceberg|Mountain|River)/i;

function extractMonuments(mapData) {
  if (!mapData || !Array.isArray(mapData.monuments)) return [];
  const seen = new Set();
  for (const m of mapData.monuments) {
    if (!m || m.sizeCategory !== "LargeMonument") continue;
    const name = String(m.type || "").trim();
    if (!name || LARGE_MONUMENT_SKIP.test(name)) continue;
    seen.add(name.replace(/\s+[A-Z]$/g, "").trim());
  }
  return [...seen].slice(0, 12);
}

/**
 * Скачивает превью карты в public/img/maps/{id}.webp, чтобы сайт не зависел
 * от внешнего CDN в момент открытия (и картинки грузились с того же домена).
 * Возвращает копию map с локальным thumb или null, если карта «производная»
 * (восстановленная по id/версии) и скачать её не удалось.
 */
async function ensureLocalThumb(map) {
  if (!map) return null;
  if (!map.remoteThumb) return map.derived ? null : map;

  if (!map.id) {
    return map.derived ? null : { ...map, thumb: map.remoteThumb };
  }

  const id = String(map.id);
  const cachePath = cacheFile("thumbs", `${id}.webp`);
  const publicPath = path.join(MAPS_DIR, `${id}.webp`);
  const localRel = `img/maps/${id}.webp`;
  let buf = null;

  if (!REFRESH) {
    try {
      const cached = fs.readFileSync(cachePath);
      if (cached.length > 500) buf = cached;
    } catch (err) {
      /* скачаем */
    }
  }

  if (!buf) {
    try {
      const downloaded = await httpGet(map.remoteThumb, {
        timeout: 20000,
        attempts: 2,
        headers: { Accept: "image/avif,image/webp,image/*,*/*;q=0.8" }
      });
      if (downloaded && downloaded.length > 500) {
        buf = downloaded;
        writeCache(cachePath, downloaded);
      }
    } catch (err) {
      buf = null;
    }
  }

  if (!buf) {
    return map.derived ? null : { ...map, thumb: map.remoteThumb };
  }

  try {
    ensureDir(MAPS_DIR);
    fs.writeFileSync(publicPath, buf);
  } catch (err) {
    return map.derived ? null : { ...map, thumb: map.remoteThumb };
  }

  usedThumbIds.add(id);
  const result = { ...map, thumb: localRel };
  delete result.derived;
  return result;
}

/* ------------------------------------------------------------------ */
/*  Rustalyzer: обогащение (карты, seed, connect)                      */
/* ------------------------------------------------------------------ */

async function buildRustalyzerEnrichment(nowMs) {
  const candidates = [];
  const seen = new Set();

  for (const org of RZ_ORGS) {
    let list = [];
    try {
      list = await loadRzOrgServers(org);
    } catch (err) {
      console.warn(`  ! Rustalyzer ${org.slug}: не удалось получить список (${err.message})`);
      continue;
    }
    for (const e of list) {
      if (seen.has(`${org.network}:${e.id}`)) continue;
      seen.add(`${org.network}:${e.id}`);
      candidates.push(e);
    }
  }
  console.log(`  Rustalyzer: ${candidates.length} кандидатов`);

  let done = 0;
  const built = await mapPool(candidates, 5, async (entry) => {
    const res = await buildEnrichmentServer(entry, nowMs);
    done++;
    if (done % 15 === 0) console.log(`    Rustalyzer ${done}/${candidates.length}`);
    return res;
  });

  const byName = new Map(); // network|normName → entry
  const magicByNumber = new Map();
  const errors = [];
  for (const r of built) {
    if (!r) continue;
    if (r.error) {
      errors.push(r);
      continue;
    }
    const key = `${r.network}|${normName(r.name)}`;
    const prev = byName.get(key);
    // При дублях (например, Rusty Moose EU Monthly) выбираем более «живой» сервер.
    if (!prev || (r.official && !prev.official) || (r.official === prev.official && r.players > prev.players)) {
      byName.set(key, r);
    }
    if (r.network === "magic-rust") {
      const num = (r.name.match(/#\s*(\d+)/) || [])[1];
      if (num) magicByNumber.set(num, r);
    }
  }
  if (errors.length) {
    console.warn(`  Rustalyzer: ошибок ${errors.length} (${errors.slice(0, 3).map((e) => e.error).join("; ")})`);
  }
  return { byName, magicByNumber };
}

async function buildEnrichmentServer(entry, nowMs) {
  const net = NETWORKS[entry.network];
  let s;
  try {
    s = await loadServerDetail(entry.id);
  } catch (err) {
    return { error: `${entry.id}: ${err.message}`, network: entry.network, name: entry.pageName };
  }

  const name = String(s.name || entry.pageName || "").trim();
  const tagNames = tagNamesOf(s);

  if (JUNK_NAME.test(name)) return { skip: true };
  const isOfficial = Boolean(net && net.official);
  if (isOfficial) {
    if (parseBool(s.modded) || tagNames.includes("modded")) return { skip: true };
    const rate = Number(s.gather_rate);
    if (Number.isFinite(rate) && rate > 1) return { skip: true };
    if (!tagNames.includes("official")) return { skip: true };
  }

  // Карта: /api/server/map даёт актуальные seed/size/rustmaps, /api/server — запасные значения.
  const mapInfo = await loadServerMap(entry.id);
  const m = mapInfo && mapInfo.server ? mapInfo.server : {};

  let seed = Number(m.world_seed || s.world_seed) || 0;
  let size = Number(m.world_size || s.world_size) || 0;
  const players = Number.isFinite(Number(m.players)) ? Number(m.players) : Number(s.players) || 0;

  const levelUrl = String(m.world_levelurl || s.world_levelurl || "");
  const mapImageUrl = String((s.extra_data && s.extra_data.map_image_url) || s.map_image_url || "");

  // Если Rustalyzer не отдал размер напрямую, его можно вытащить из имени файла карты:
  // .../procedural__4250_xxxxx.4250....
  if (!size) {
    const sizeMatch = `${levelUrl} ${mapImageUrl}`.match(/procedural__(\d+)_/i);
    if (sizeMatch) size = Number(sizeMatch[1]) || 0;
  }

  let map = null;
  let keyMonuments = [];

  // 1) Полный путь: seed + размер → RustMaps API (превью, большая картинка, монументы).
  if (seed > 0 && size > 0) {
    const rm = await loadRustmaps(size, seed);
    const rmFromRz = (mapInfo && mapInfo.rustmaps) || {};
    const id = (rm && rm.id) || rmFromRz.id || null;
    const thumb = (rm && rm.thumbnailUrl) || rmFromRz.thumbnailUrl || null;
    const image = (rm && rm.imageUrl) || null;
    if (id || thumb || image) {
      map = {
        id: id || null,
        remoteThumb: thumb || image || null,
        image: image || thumb || null,
        page: (rmFromRz && rmFromRz.url) || (id ? `https://rustmaps.com/map/${id}` : null)
      };
      keyMonuments = extractMonuments(rm);
    }
  }

  // 2) Запасной путь: Rustalyzer знает id/версию карты (world_levelurl или mapInfo.rustmaps),
  //    даже когда seed не отдаётся (например, US-серверы Rustoria или Rusticated Hardcore).
  if (!map) {
    const rmFromRz = (mapInfo && mapInfo.rustmaps) || null;
    let version = null;
    let id = null;

    if (rmFromRz && rmFromRz.id) {
      id = rmFromRz.id;
      const vm = String(rmFromRz.thumbnailUrl || rmFromRz.url || "").match(/\/maps\/(\d+)\//);
      if (vm) version = vm[1];
    }
    if (!id) {
      const lm = levelUrl.match(/maps\.rustmaps\.com\/(\d+)\/([a-f0-9]{32})\//i);
      if (lm) {
        version = lm[1];
        id = lm[2];
      }
    }

    if (id) {
      const remoteThumb =
        (rmFromRz && rmFromRz.thumbnailUrl) ||
        (version ? `https://content.rustmaps.com/maps/${version}/${id}/thumbnail.webp` : null);
      const bigImage = version
        ? `https://content.rustmaps.com/maps/${version}/${id}/map_raw_normalized.webp`
        : null;
      map = {
        id,
        remoteThumb,
        image: (rmFromRz && rmFromRz.imageUrl) || bigImage || remoteThumb,
        page: (rmFromRz && rmFromRz.url) || `https://rustmaps.com/map/${id}`,
        derived: true
      };
    }
  }

  // Сохраняем превью локально (public/img/maps/…), чтобы карточки не зависели от внешнего CDN.
  if (map) {
    map = await ensureLocalThumb(map);
    if (!map) keyMonuments = [];
  }

  const host = m.favendpoint || s.favendpoint || s.addr;
  const port = s.port || s.query_port;
  const connect = host && port ? `${host}:${port}` : null;

  // «Свежесть» онлайн-данных Rustalyzer
  const lastFetch = s.last_fetch ? Date.parse(String(s.last_fetch).replace(" ", "T").replace(/\+00$/, "Z")) : null;

  return {
    id: String(s.id || entry.id),
    network: entry.network,
    name,
    official: isOfficial,
    players,
    maxPlayers: Number(s.max_players) || 0,
    group: parseGroupFromRz(s),
    region: regionFromRustalyzer(s),
    lastWipe: s.born ? Date.parse(String(s.born).replace(" ", "T").replace(/\+00$/, "Z")) : null,
    nextWipeRz: mapInfo && mapInfo.server ? Date.parse(String(mapInfo.server.wipe_next || "").replace(" ", "T").replace(/\+00$/, "Z")) : null,
    seed: seed || null,
    size: size || null,
    map,
    keyMonuments,
    connect,
    addr: s.addr || null,
    port: s.port || null,
    queryPort: s.query_port || null,
    favendpoint: m.favendpoint || s.favendpoint || null,
    allowFutureWipe: true,
    lastFetch,
    tags: tagNames
  };
}

/* ------------------------------------------------------------------ */
/*  Сборка итогового сервера                                           */
/* ------------------------------------------------------------------ */

function modeFromRustyWipe(rw, network) {
  const name = rw.name;
  const rate = parseRateValue(rw.rateRaw, name);
  if (network === "magic-rust" || network === "mirage-rust") {
    let flavor = "Modded";
    // «Kлaccикa» в названиях Magic Rust набрана смесью латиницы и кириллицы,
    // поэтому допускаем оба варианта букв K/к, A/a, C/c.
    if (/classic|[kк]л[аa][cс][cс]?ик/i.test(name)) flavor = "Классика";
    else if (/vanilla/i.test(name)) flavor = "Vanilla";
    else if (/modded/i.test(name)) flavor = "Modded";
    return { flavor, rate: rate || (flavor === "Классика" ? 1 : null) };
  }
  const lower = name.toLowerCase();
  if (/hardcore/.test(lower)) return { flavor: "Hardcore", rate: 1 };
  if (/softcore/.test(lower)) return { flavor: "Softcore", rate: 1 };
  if (/pve/.test(lower)) return { flavor: "PvE", rate: 1 };
  return { flavor: "Vanilla", rate: 1 };
}

async function main() {
  const startedAt = Date.now();
  const nowMs = Date.now();
  console.log("WipeTracker data update");
  console.log("Кэш:", CACHE, REFRESH ? "(refresh: кэш игнорируется)" : "");

  /* 1. RustyWipe: списки серверов */
  console.log("\n[1/4] RustyWipe: списки серверов…");
  const rwRows = [];
  for (const org of RW_ORGS) {
    try {
      const rows = await loadRustyWipeOrg(org);
      rwRows.push(...rows);
      const byType = {};
      for (const r of rows) byType[r.typeTag || "?"] = (byType[r.typeTag || "?"] || 0) + 1;
      console.log(`  ${org.slug}: ${rows.length} серверов ${JSON.stringify(byType)}`);
    } catch (err) {
      console.warn(`  ! ${org.slug}: ${err.message}`);
    }
  }

  // Защита от затирания данных: если RustyWipe не отдал списки (например, с GitHub Actions),
  // прерываемся до запросов к Rustalyzer и до перезаписи public/servers-data.js.
  if (rwRows.length < 50) {
    throw new Error(
      `RustyWipe не вернул список серверов (получено ${rwRows.length}) — источники недоступны. Файл данных не изменён.`
    );
  }

  /* 2. Rustalyzer: карты, seed, connect */
  console.log("\n[2/4] Rustalyzer: детали серверов и карты…");
  const rz = await buildRustalyzerEnrichment(nowMs);
  console.log(`  Совпадений по имени: ${rz.byName.size}, Magic Rust по номеру: ${rz.magicByNumber.size}`);

  /* 3. Слияние */
  console.log("\n[3/4] Слияние данных…");
  const seenKeys = new Set();
  const servers = [];
  let skipped = { nonOfficial: 0, noCadence: 0, junk: 0, duplicate: 0, moddedEmpty: 0 };

  for (const rw of rwRows) {
    const net = NETWORKS[rw.network];
    if (!net) continue;

    if (rw.kind === "official") {
      if (rw.typeTag !== "Official") {
        skipped.nonOfficial++;
        continue;
      }
    }
    const type = cadenceToType(rw.cadenceRaw);
    if (!type) {
      skipped.noCadence++;
      continue;
    }
    if (JUNK_NAME.test(rw.name)) {
      skipped.junk++;
      continue;
    }
    // На странице моддедов не показываем пустые/дублирующие серверы.
    if (rw.kind !== "official" && !(rw.players > 0)) {
      skipped.moddedEmpty++;
      continue;
    }
    if (!rw.slug || seenKeys.has(rw.slug)) {
      skipped.duplicate++;
      continue;
    }
    seenKeys.add(rw.slug);

    // Ищем обогащение на Rustalyzer
    let rzEntry = rz.byName.get(`${rw.network}|${normName(rw.name)}`) || null;
    if (!rzEntry && rw.network === "magic-rust") {
      const num = (rw.name.match(/#\s*(\d+)/) || [])[1];
      if (num) rzEntry = rz.magicByNumber.get(num) || null;
    }

    const lastWipe = rw.lastWipe || (rzEntry && rzEntry.lastWipe) || null;
    const calcNext = computeNextWipe(lastWipe, type, nowMs);
    // Дата RustyWipe — основная, если она ещё в будущем; иначе считаем сами.
    let nextWipe = rw.nextWipe && rw.nextWipe > nowMs ? rw.nextWipe : calcNext;
    // Если RustyWipe дал «monthly», а следующий вайп не совпадает с forced wipe — доверяем расчёту.
    if (type === "monthly" && nextWipe) {
      const forced = nextForcedAfter(nowMs);
      if (Math.abs(nextWipe - forced) > 6 * HOUR) {
        nextWipe = forced;
      }
    }

    const group = parseGroup(rw.groupRaw) || (rzEntry && rzEntry.group) || { limit: null, label: "без лимита" };
    const regionKey = regionFromRustyWipe(rw.regionRaw);
    const region = regionKey !== "OTHER" ? regionKey : (rzEntry && rzEntry.region) || "OTHER";
    const mode = modeFromRustyWipe(rw, rw.network);

    servers.push({
      id: rw.slug,
      network: rw.network,
      name: rw.name,
      type,
      players: rw.players,
      maxPlayers: rw.maxPlayers,
      groupLimit: group.limit,
      groupLabel: group.label,
      mode: mode.flavor,
      rate: mode.rate,
      extras: rw.extras || [],
      continent: region,
      lastWipe,
      nextWipe,
      nextWipeCalc: calcNext,
      nextWipeSource: rw.nextWipe && rw.nextWipe > nowMs ? "rustywipe" : "calc",
      lastWipeSource: rw.lastWipe ? "rustywipe" : rzEntry ? "rustalyzer" : null,
      rzId: rzEntry ? rzEntry.id : null,
      seed: rzEntry ? rzEntry.seed : null,
      size: rzEntry ? rzEntry.size : null,
      map: rzEntry ? rzEntry.map : null,
      keyMonuments: rzEntry ? rzEntry.keyMonuments : [],
      connect: null,
      rzConnect: (rzEntry && rzEntry.connect) || null,
      rwSlug: rw.slug,
      sourceUrl: `https://rustywipe.com/server/${rw.slug}`,
      rzUrl: rzEntry ? `https://www.rustalyzer.com/server/${rzEntry.id}` : null,
      tags: rzEntry ? rzEntry.tags : []
    });
  }

  // Совпадения для лога
  const matched = servers.filter((s) => s.rzId).length;
  const withMap = servers.filter((s) => s.map && s.map.thumb).length;
  console.log(`  Серверов после фильтров: ${servers.length}; с данными Rustalyzer: ${matched}; с картой: ${withMap}`);
  console.log("  Пропущено:", JSON.stringify(skipped));

  // Расхождения nextWipe: RustyWipe vs наш расчёт
  let mismatches = 0;
  for (const s of servers) {
    if (s.nextWipe && s.nextWipeCalc && Math.abs(s.nextWipe - s.nextWipeCalc) > 2 * HOUR) {
      mismatches++;
      if (mismatches <= 12) {
        console.log(`    ~ ${s.name}: ${s.type}; RW ${new Date(s.nextWipe).toISOString().slice(0, 16)}Z, расчёт ${new Date(s.nextWipeCalc).toISOString().slice(0, 16)}Z`);
      }
    }
  }
  console.log(`  Расхождений nextWipe > 2 ч: ${mismatches}`);

  /* 4. Connect-команды: берём client.connect со страницы RustyWipe */
  console.log("\n[4/4] Connect-команды (RustyWipe /server/…)...");
  // Для Facepunch страницы часто недоступны — используем запасной вариант из Rustalyzer.
  const needConnect = servers.filter((s) => s.network !== "facepunch");
  console.log(`  Проверяем страниц: ${needConnect.length}`);
  let connectDone = 0;
  await mapPool(needConnect, 3, async (s) => {
    const c = await loadRustyWipeConnect(s.rwSlug);
    if (c) s.connect = c;
    connectDone++;
    if (connectDone % 25 === 0) console.log(`    connect ${connectDone}/${needConnect.length}`);
  });

  // Чистим служебные поля, подставляем запасной connect
  for (const s of servers) {
    if (!s.connect && s.rzConnect) s.connect = s.rzConnect;
    delete s.rzConnect;
    delete s.nextWipeCalc;
    delete s.nextWipeSource;
    delete s.lastWipeSource;
    delete s.rwSlug;
    delete s.tags;
  }
  console.log(`  Connect есть у ${servers.filter((s) => s.connect).length} из ${servers.length}`);

  /* 5. Сортировка и разбиение */
  const orderOf = (s) => {
    const i = NETWORK_ORDER.indexOf(s.network);
    return i < 0 ? 99 : i;
  };

  const official = servers
    .filter((s) => NETWORKS[s.network] && NETWORKS[s.network].official)
    .sort((a, b) => {
      const n = orderOf(a) - orderOf(b);
      if (n !== 0) return n;
      return a.name.localeCompare(b.name, "en");
    });

  const modded = servers
    .filter((s) => NETWORKS[s.network] && !NETWORKS[s.network].official)
    .sort((a, b) => {
      const n = orderOf(a) - orderOf(b);
      if (n !== 0) return n;
      return b.players - a.players;
    });

  // Повторная проверка перед записью: не даём затереть хорошие данные пустыми.
  if (official.length < 50) {
    throw new Error(
      `Получено слишком мало официальных серверов (${official.length}) — источники недоступны. Файл данных не изменён.`
    );
  }

  // Чистим локальные превью карт, которые больше не используются в данных
  // (только после успешной сборки, чтобы не удалить карты при сбое источников).
  try {
    for (const f of fs.readdirSync(MAPS_DIR)) {
      if (!/\.(webp|jpg|jpeg|png)$/i.test(f)) continue;
      const id = f.replace(/\.[^.]+$/, "");
      if (!usedThumbIds.has(id)) fs.unlinkSync(path.join(MAPS_DIR, f));
    }
  } catch (err) {
    /* папки ещё нет — нечего чистить */
  }

  // Сети, реально присутствующие в данных (для фильтра)
  const networks = {};
  for (const key of NETWORK_ORDER) {
    const list = servers.filter((s) => s.network === key);
    if (!list.length) continue;
    networks[key] = {
      name: NETWORKS[key].name,
      official: NETWORKS[key].official,
      count: list.length,
      withMap: list.filter((s) => s.map && s.map.thumb).length
    };
  }

  const countMap = (arr) => arr.filter((s) => s.map && s.map.thumb).length;
  const data = {
    meta: {
      generatedAt: new Date(nowMs).toISOString(),
      version: 2,
      sources: ["RustyWipe", "Rustalyzer", "RustMaps"],
      officialCount: official.length,
      moddedCount: modded.length,
      officialWithMap: countMap(official),
      moddedWithMap: countMap(modded),
      officialPlayers: official.reduce((sum, s) => sum + (s.players || 0), 0),
      moddedPlayers: modded.reduce((sum, s) => sum + (s.players || 0), 0),
      networks
    },
    official,
    modded
  };

  ensureDir(path.dirname(OUT_FILE));
  const js =
    "/* Сгенерировано scripts/update-data.js — не редактируй вручную. */\n" +
    "/* Обновление: node scripts/update-data.js */\n" +
    "window.WIPETRACKER_DATA = " +
    JSON.stringify(data, null, 1) +
    ";\n";
  fs.writeFileSync(OUT_FILE, js, "utf8");

  console.log("\nГотово за " + ((Date.now() - startedAt) / 1000).toFixed(1) + " с");
  console.log(`Официальных: ${official.length} (с картой ${data.meta.officialWithMap}), моддед: ${modded.length} (с картой ${data.meta.moddedWithMap})`);
  console.log(`Онлайн (на момент сбора): официальные ${data.meta.officialPlayers}, моддед ${data.meta.moddedPlayers}`);
  console.log(`Файл: ${OUT_FILE} (${(js.length / 1024).toFixed(1)} КБ)`);

  const byNet = {};
  for (const s of official) byNet[s.network] = (byNet[s.network] || 0) + 1;
  console.log("Официальные по сетям:", JSON.stringify(byNet));
  const byType = {};
  for (const s of official) byType[s.type] = (byType[s.type] || 0) + 1;
  console.log("Официальные по типу:", JSON.stringify(byType));
  const modNet = {};
  for (const s of modded) modNet[s.network] = (modNet[s.network] || 0) + 1;
  console.log("Моддед по сетям:", JSON.stringify(modNet));
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
