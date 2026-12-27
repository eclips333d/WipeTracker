/* ------------------------------------------------------------------ */
/*  WipeTracker — логика трекера вайпов и карт серверов Rust           */
/*  Официальные и модифицированные серверы, без внешних зависимостей.  */
/* ------------------------------------------------------------------ */

(() => {
  "use strict";

  const PAGE = document.body.dataset.page === "modded" ? "modded" : "official";
  const IS_MODDED = PAGE === "modded";
  // Адрес API: пусто = тот же origin (сайт и API отдаёт server/server.js).
  const API_BASE = String(window.WIPETRACKER_API || "").replace(/\/+$/, "");
  // Статическая сборка для GitHub Pages: данные лежат рядом в servers-data.js,
  // бэкенд и проверка подписки не нужны.
  const STATIC_MODE = window.WIPETRACKER_STATIC === true;
  const STATIC_BUILD = String(window.WIPETRACKER_STATIC_BUILD || "1");

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  // На телефоне первая порция меньше, чтобы страница не растягивалась на десятки экранов.
  const PAGE_SIZE = window.innerWidth <= 640 ? 12 : 24;

  const THEME_KEY = "wipetracker:theme";
  const THEME_COLOR = { dark: "#0f0f0e", light: "#f2f0e9" };

  const TG_EXPECTED = window.__WT_TG_EXPECTED === true;
  const TG_EVENT = "wt:telegram-ready";
  let tgApp = null;
  let tgBackBound = false;

  /* ------------------------------------------------------------------ */
  /*  Форматирование                                                     */
  /* ------------------------------------------------------------------ */

  const nf0 = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
  const fmt = (n) => nf0.format(Math.max(0, Math.round(Number(n) || 0)));

  function plural(n, forms) {
    const abs = Math.abs(Math.round(Number(n) || 0)) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return forms[2];
    if (last > 1 && last < 5) return forms[1];
    if (last === 1) return forms[0];
    return forms[2];
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });
  }

  function icon(name) {
    return `<svg aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  }

  function safeHref(url) {
    const u = String(url || "");
    return /^https?:\/\//i.test(u) ? u : "";
  }

  /** Для <img>: можно локальный путь img/… или внешний http(s)-URL. */
  function safeImg(url) {
    const u = String(url || "");
    return /^(https?:\/\/|img\/)/i.test(u) ? u : "";
  }

  const MONTHS_SHORT = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
  const MONTHS_GEN = [
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря"
  ];
  const WEEKDAYS_SHORT = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
  const WEEKDAYS_FULL = [
    "воскресенье",
    "понедельник",
    "вторник",
    "среда",
    "четверг",
    "пятница",
    "суббота"
  ];

  const pad2 = (n) => String(n).padStart(2, "0");

  function fmtDayMonth(ts, withYear = false) {
    if (!Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    const nowYear = new Date().getFullYear();
    const year = withYear && d.getFullYear() !== nowYear ? ` ${d.getFullYear()}` : "";
    return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}${year}`;
  }

  function fmtWipeDate(ts) {
    if (!Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    const nowYear = new Date().getFullYear();
    const year = d.getFullYear() !== nowYear ? ` ${d.getFullYear()}` : "";
    return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}${year}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtDateTimeShort(ts) {
    if (!Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtFullDate(ts) {
    if (!Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    return `${WEEKDAYS_FULL[d.getDay()]}, ${d.getDate()} ${MONTHS_GEN[d.getMonth()]} ${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtAgo(ts, now) {
    if (!Number.isFinite(ts)) return "нет данных";
    const diff = now - ts;
    if (diff < 0) return `через ${fmtCountdown(ts, now)}`;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "только что";
    if (mins < 60) return `${mins} мин назад`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} ч назад`;
    const days = Math.floor(hours / 24);
    if (days < 45) return `${days} дн. назад`;
    const months = Math.floor(days / 30);
    return `${months} мес. назад`;
  }

  function fmtCountdown(ts, now) {
    const diff = Number(ts) - now;
    if (!Number.isFinite(diff)) return "—";
    if (diff <= 0) return "прошёл";
    if (diff < 60000) return "меньше минуты";
    const totalMin = Math.floor(diff / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days >= 1) return hours > 0 ? `${days} д ${hours} ч` : `${days} д`;
    if (hours >= 1) return `${hours} ч ${mins} мин`;
    return `${mins} мин`;
  }

  function countdownClass(ts, now) {
    const diff = ts - now;
    if (diff <= 0) return " is-past";
    if (diff < 24 * HOUR) return " is-soon";
    return "";
  }

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  /* ------------------------------------------------------------------ */
  /*  Тема оформления: чёрная топография (по умолчанию) и светлая        */
  /* ------------------------------------------------------------------ */

  function currentTheme() {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
  }

  function applyTheme(theme) {
    const next = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", THEME_COLOR[next]);
    const btn = $("#themeBtn");
    if (btn) {
      const label = next === "light" ? "Переключить на тёмную тему" : "Переключить на светлую тему";
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
      btn.setAttribute("aria-pressed", next === "light" ? "true" : "false");
    }
    tgSyncChrome();
    return next;
  }

  function toggleTheme() {
    const next = currentTheme() === "light" ? "dark" : "light";
    applyTheme(next);
    haptic("light");
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (err) {
      /* localStorage недоступен — тема просто переключится до перезагрузки */
    }
  }

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_KEY);
    } catch (err) {
      /* localStorage недоступен — остаётся тёмная тема */
    }
    applyTheme(saved === "light" ? "light" : "dark");
    const btn = $("#themeBtn");
    if (btn) btn.addEventListener("click", toggleTheme);
  }

  /* ------------------------------------------------------------------ */
  /*  Telegram Mini App                                                  */
  /*  SDK грузится только при запуске внутри Telegram (см. <head>).      */
  /* ------------------------------------------------------------------ */

  function getTelegramWebApp() {
    try {
      return (window.Telegram && window.Telegram.WebApp) || null;
    } catch (err) {
      return null;
    }
  }

  function inTelegram() {
    if (!tgApp) return false;
    if (TG_EXPECTED) return true;
    try {
      return Boolean(
        (tgApp.initData && tgApp.initData.length) ||
          (tgApp.platform && tgApp.platform !== "unknown")
      );
    } catch (err) {
      return false;
    }
  }

  function tgSyncChrome() {
    if (!inTelegram()) return;
    const color = THEME_COLOR[currentTheme()];
    try {
      if (typeof tgApp.setHeaderColor === "function") tgApp.setHeaderColor(color);
    } catch (err) {
      /* старые версии Telegram могут не поддерживать метод */
    }
    try {
      if (typeof tgApp.setBackgroundColor === "function") tgApp.setBackgroundColor(color);
    } catch (err) {
      /* ignore */
    }
  }

  function haptic(kind) {
    if (!inTelegram() || !tgApp.HapticFeedback) return;
    try {
      if (kind === "success" || kind === "error") {
        tgApp.HapticFeedback.notificationOccurred(kind);
      } else {
        tgApp.HapticFeedback.impactOccurred("light");
      }
    } catch (err) {
      /* ignore */
    }
  }

  function tgShowBackButton(show) {
    if (!inTelegram() || !tgApp.BackButton) return;
    try {
      if (show) tgApp.BackButton.show();
      else tgApp.BackButton.hide();
    } catch (err) {
      /* ignore */
    }
  }

  function initTelegram() {
    const app = getTelegramWebApp();
    if (!app || tgApp) return;
    tgApp = app;
    try {
      if (typeof app.ready === "function") app.ready();
    } catch (err) {
      /* ignore */
    }
    try {
      if (typeof app.expand === "function") app.expand();
    } catch (err) {
      /* ignore */
    }
    try {
      if (typeof app.disableVerticalSwipes === "function") app.disableVerticalSwipes();
    } catch (err) {
      /* метод появился в Bot API 7.7 */
    }
    try {
      if (app.BackButton && typeof app.BackButton.onClick === "function" && !tgBackBound) {
        app.BackButton.onClick(() => {
          const modal = $("#modal");
          if (modal && !modal.hidden) closeModal();
        });
        tgBackBound = true;
      }
      if (app.BackButton && typeof app.BackButton.hide === "function") app.BackButton.hide();
    } catch (err) {
      /* ignore */
    }
    tgSyncChrome();
  }

  function initTelegramIntegration() {
    if (getTelegramWebApp()) {
      initTelegram();
      return;
    }
    if (TG_EXPECTED) window.addEventListener(TG_EVENT, initTelegram, { once: true });
  }

  /* ------------------------------------------------------------------ */
  /*  Справочники                                                        */
  /* ------------------------------------------------------------------ */

  const TYPES = {
    monthly: {
      label: "Ежемесячный",
      shortLabel: "ежемес.",
      cls: "monthly",
      order: 0,
      desc: "Карта и блюпринты — раз в месяц, в forced wipe."
    },
    biweekly: {
      label: "Двухнедельный",
      shortLabel: "2 недели",
      cls: "biweekly",
      order: 1,
      desc: "Карта — раз в две недели, блюпринты — в forced wipe."
    },
    weekly: {
      label: "Еженедельный",
      shortLabel: "еженед.",
      cls: "weekly",
      order: 2,
      desc: "Карта — каждую неделю, блюпринты — в forced wipe."
    },
    semiweekly: {
      label: "2 раза в неделю",
      shortLabel: "2 р/нед",
      cls: "semiweekly",
      order: 3,
      desc: "Карта вайпается дважды в неделю."
    }
  };
  const TYPE_ORDER = ["monthly", "biweekly", "weekly", "semiweekly"];

  const REGIONS = {
    EU: "Европа",
    NA: "Северная Америка",
    AS: "Азия",
    OC: "Океания",
    SA: "Южная Америка",
    ME: "Ближний Восток",
    AF: "Африка",
    OTHER: "Другие"
  };
  const REGION_ORDER = ["EU", "NA", "AS", "OC", "SA", "ME", "AF", "OTHER"];

  const SORT_OPTIONS = ["online", "wipe", "fresh", "name"];
  const DEFAULT_SORT = "online";

  /* ------------------------------------------------------------------ */
  /*  Данные                                                             */
  /* ------------------------------------------------------------------ */

  function countMap(list) {
    return list.filter(hasMap).length;
  }

  function hasMap(s) {
    return Boolean(s && s.map && s.map.thumb);
  }

  // Данные приходят с бэкенда только после проверки подписки (или для админов).
  let DATA = null;
  let DATA_OK = false;
  let META = {};
  let NETWORKS_META = {};
  let DATASET = [];
  let SERVER_BY_ID = new Map();
  let GENERATED_AT = Date.now();

  function applyData(raw) {
    DATA = raw;
    DATA_OK = Boolean(DATA && Array.isArray(DATA[PAGE]));
    META = (DATA && DATA.meta) || {};
    NETWORKS_META = META.networks || {};
    DATASET = DATA_OK ? DATA[PAGE].slice() : [];
    SERVER_BY_ID = new Map(DATASET.map((s) => [s.id, s]));
    GENERATED_AT = Date.parse(META.generatedAt || "") || Date.now();
  }

  const state = {
    search: "",
    network: "all",
    type: "all",
    region: "all",
    day: null,
    sort: DEFAULT_SORT,
    visible: PAGE_SIZE,
    nearestTs: null
  };

  /* ------------------------------------------------------------------ */
  /*  URL                                                                */
  /* ------------------------------------------------------------------ */

  function readUrlState() {
    let p;
    try {
      p = new URLSearchParams(location.search);
    } catch (err) {
      return;
    }
    const q = p.get("q");
    if (q) state.search = q;

    const net = p.get("network");
    if (net && net !== "all" && NETWORKS_META[net] && NETWORKS_META[net].official === !IS_MODDED) {
      state.network = net;
    }

    const type = p.get("type");
    if (type && type !== "all" && TYPES[type] && DATASET.some((s) => s.type === type)) {
      state.type = type;
    }

    const region = p.get("region");
    if (region && region !== "all" && REGIONS[region] && DATASET.some((s) => s.continent === region)) {
      state.region = region;
    }

    const day = p.get("day");
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) state.day = day;

    const sort = p.get("sort");
    if (sort && SORT_OPTIONS.includes(sort)) state.sort = sort;
  }

  function syncUrl() {
    try {
      const p = new URLSearchParams();
      if (state.search.trim()) p.set("q", state.search.trim());
      if (state.network !== "all") p.set("network", state.network);
      if (state.type !== "all") p.set("type", state.type);
      if (state.region !== "all") p.set("region", state.region);
      if (state.day) p.set("day", state.day);
      if (state.sort !== DEFAULT_SORT) p.set("sort", state.sort);
      const qs = p.toString();
      history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
    } catch (err) {
      /* file:// или песочница — просто не синхронизируем URL */
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Тост и буфер обмена                                                */
  /* ------------------------------------------------------------------ */

  let toastTimer = null;
  function toast(message) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2600);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (err) {
      /* пробуем запасной способ */
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Подписи                                                            */
  /* ------------------------------------------------------------------ */

  function typeInfo(type) {
    return TYPES[type] || TYPES.monthly;
  }

  function networkInfo(key) {
    return NETWORKS_META[key] || { name: key, official: !IS_MODDED };
  }

  function regionLabel(key) {
    return REGIONS[key] || REGIONS.OTHER;
  }

  function fmtRate(rate) {
    if (rate == null) return "";
    const n = Number(rate);
    if (!Number.isFinite(n)) return "";
    return Number.isInteger(n) ? String(n) : String(n).replace(".", ",");
  }

  function modeLabel(s) {
    if (IS_MODDED) {
      const base = s.mode || "Modded";
      return s.rate != null ? `${base} ${fmtRate(s.rate)}x` : base;
    }
    return s.mode || "Vanilla";
  }

  function noMapReason(s) {
    return "RustLite пока не получил карту текущего вайпа — она появится при следующем обновлении";
  }

  function mapMetaLabel(s) {
    if (!hasMap(s)) return "";
    if (s.seed) return `${fmt(s.size)} · seed ${fmt(s.seed)}`;
    if (s.size) return `${fmt(s.size)} · карта вайпа`;
    return "карта вайпа";
  }

  function mapAltText(s) {
    return s.seed ? `размер ${fmt(s.size)}, seed ${fmt(s.seed)}` : "карта текущего вайпа";
  }

  function shortServerName(name) {
    return String(name || "")
      .replace(/^Rustafied\.com\s*-\s*/i, "")
      .replace(/^Rustoria\.co\s*-\s*/i, "")
      .replace(/^Rusticated\.com\s*-\s*/i, "")
      .replace(/^Rustopia\.gg\s*-\s*/i, "")
      .replace(/^Rusty Moose\s*\|?\s*/i, "Moose ")
      .replace(/\|\s*$/, "")
      .trim();
  }

  /** Более короткое имя для подписи «до вайпа · …» в сводке. */
  function statServerName(name) {
    return String(name || "")
      .replace(/\s*\|\s*(Wipe|Baйп|Вайп)\s+\d{1,2}\.\d{1,2}.*$/i, "")
      .replace(/\s*\((?:No limit|Solo\/Duo\/Trio|Solo\/Duo|Duo|Trio|Biweekly|Monthly|[^)]*SOLO[^)]*)\)/gi, "")
      .replace(/\s*\|\s*(Pyccкий|HOBOCИБ|HOBOCИБ|Pyccкий)\s*$/i, "")
      .trim();
  }

  /* ------------------------------------------------------------------ */
  /*  Фильтрация и сортировка                                            */
  /* ------------------------------------------------------------------ */

  function normalizeSearch(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/ё/g, "е")
      .trim();
  }

  function serverHaystack(s) {
    const net = networkInfo(s.network);
    return normalizeSearch(
      [s.name, net.name, s.network, s.mode, s.groupLabel, s.type, modeLabel(s)].join(" ")
    );
  }

  /**
   * Проверяет сервер по всем активным фильтрам, кроме одного (ignore).
   * Нужно для подсчёта чисел на чипах: «Сколько серверов останется,
   * если выбрать эту сеть / тип / регион при остальных активных фильтрах».
   */
  function matchesBase(s, ignore) {
    const now = Date.now();
    const words = normalizeSearch(state.search).split(/\s+/).filter(Boolean);
    if (ignore !== "network" && state.network !== "all" && s.network !== state.network) return false;
    if (ignore !== "type" && state.type !== "all" && s.type !== state.type) return false;
    if (ignore !== "region" && state.region !== "all" && s.continent !== state.region) return false;
    if (state.day && !(s.nextWipe > now && dayKey(s.nextWipe) === state.day)) return false;
    if (words.length) {
      const hay = serverHaystack(s);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  }

  function countMatching(ignore, predicate) {
    let n = 0;
    for (const s of DATASET) {
      if (predicate(s) && matchesBase(s, ignore)) n++;
    }
    return n;
  }

  function filteredServers() {
    return DATASET.filter((s) => matchesBase(s, null));
  }

  function sortServers(list) {
    const now = Date.now();
    const arr = list.slice();
    if (state.sort === "wipe") {
      const key = (s) => (s.nextWipe > now ? s.nextWipe : Number.MAX_SAFE_INTEGER);
      arr.sort((a, b) => key(a) - key(b) || (b.players || 0) - (a.players || 0));
    } else if (state.sort === "fresh") {
      arr.sort((a, b) => (b.lastWipe || 0) - (a.lastWipe || 0) || (b.players || 0) - (a.players || 0));
    } else if (state.sort === "online") {
      arr.sort((a, b) => (b.players || 0) - (a.players || 0));
    } else if (state.sort === "name") {
      arr.sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"));
    }
    return arr;
  }

  /* ------------------------------------------------------------------ */
  /*  Чипы фильтров                                                      */
  /* ------------------------------------------------------------------ */

  function renderNetworkChips() {
    const wrap = $("#networkChips");
    if (!wrap) return;
    const networks = Object.entries(NETWORKS_META).filter(
      ([key, n]) => n && n.official === !IS_MODDED && n.count > 0
    );
    const total = countMatching("network", () => true);
    const html = [
      `<button class="filter-chip${state.network === "all" ? " is-active" : ""}" type="button" data-filter="network" data-value="all" aria-pressed="${state.network === "all"}">Все сети<i>${fmt(total)}</i></button>`
    ];
    for (const [key, n] of networks) {
      const active = state.network === key;
      const count = countMatching("network", (s) => s.network === key);
      if (count === 0 && !active) continue;
      html.push(
        `<button class="filter-chip${active ? " is-active" : ""}" type="button" data-filter="network" data-value="${esc(key)}" aria-pressed="${active}"><span class="net-dot net-${esc(key)}"></span>${esc(n.name)}<i>${fmt(count)}</i></button>`
      );
    }
    wrap.innerHTML = html.join("");
  }

  function renderTypeChips() {
    const wrap = $("#typeChips");
    if (!wrap) return;
    const total = countMatching("type", () => true);
    const html = [
      `<button class="filter-chip${state.type === "all" ? " is-active" : ""}" type="button" data-filter="type" data-value="all" aria-pressed="${state.type === "all"}">Все типы<i>${fmt(total)}</i></button>`
    ];
    for (const type of TYPE_ORDER) {
      const t = TYPES[type];
      const active = state.type === type;
      const count = countMatching("type", (s) => s.type === type);
      if (count === 0 && !active) continue;
      html.push(
        `<button class="filter-chip${active ? " is-active" : ""}" type="button" data-filter="type" data-value="${esc(type)}" aria-pressed="${active}">${esc(t.label)}<i>${fmt(count)}</i></button>`
      );
    }
    wrap.innerHTML = html.join("");
  }

  function renderRegionChips() {
    const wrap = $("#regionChips");
    if (!wrap) return;
    const total = countMatching("region", () => true);
    const html = [
      `<button class="filter-chip${state.region === "all" ? " is-active" : ""}" type="button" data-filter="region" data-value="all" aria-pressed="${state.region === "all"}">Все регионы<i>${fmt(total)}</i></button>`
    ];
    for (const region of REGION_ORDER) {
      const active = state.region === region;
      const count = countMatching("region", (s) => s.continent === region);
      if (count === 0 && !active) continue;
      html.push(
        `<button class="filter-chip${active ? " is-active" : ""}" type="button" data-filter="region" data-value="${esc(region)}" aria-pressed="${active}">${esc(REGIONS[region])}<i>${fmt(count)}</i></button>`
      );
    }
    wrap.innerHTML = html.join("");
  }

  function renderChips() {
    renderNetworkChips();
    renderTypeChips();
    renderRegionChips();
  }

  function hasActiveFilters() {
    return Boolean(
      state.search.trim() ||
        state.network !== "all" ||
        state.type !== "all" ||
        state.region !== "all" ||
        state.day
    );
  }

  function updateResetVisibility() {
    const btn = $("#resetFiltersBtn");
    if (btn) btn.hidden = !hasActiveFilters();
  }

  /* ------------------------------------------------------------------ */
  /*  Быстрая сводка                                                     */
  /* ------------------------------------------------------------------ */

  function renderQuickStats() {
    const wrap = $("#quickStats");
    if (!wrap) return;
    const now = Date.now();
    const withMap = countMap(DATASET);
    const online = DATASET.reduce((sum, s) => sum + (Number(s.players) || 0), 0);
    const upcoming = DATASET.filter((s) => s.nextWipe > now).sort(
      (a, b) => a.nextWipe - b.nextWipe || (b.players || 0) - (a.players || 0)
    );
    const nearest = upcoming[0] || null;

    state.nearestTs = nearest ? nearest.nextWipe : null;

    const items = [
      {
        icon: "server",
        value: fmt(DATASET.length),
        label: `из них ${fmt(withMap)} с картой вайпа`
      },
      {
        icon: "users",
        value: fmt(online),
        label: "онлайн на момент обновления"
      },
      {
        icon: "clock",
        ts: nearest ? nearest.nextWipe : null,
        value: nearest ? fmtCountdown(nearest.nextWipe, now) : "—",
        label: nearest ? `до вайпа · ${statServerName(nearest.name)}` : "нет данных о вайпах",
        title: nearest ? nearest.name : ""
      }
    ];

    wrap.innerHTML = items
      .map((it) => {
        const cls = it.ts ? `stat-value${countdownClass(it.ts, now)}` : "stat-value";
        const attr = it.ts ? ` data-ts="${it.ts}"` : "";
        const title = it.title ? ` title="${esc(it.title)}"` : "";
        return `<div class="stat">
          <div class="${cls}"${attr}>${esc(it.ts ? fmtCountdown(it.ts, now) : it.value)}</div>
          <div class="stat-label"${title}>${esc(it.label)}</div>
        </div>`;
      })
      .join("");
  }

  /* ------------------------------------------------------------------ */
  /*  Лента ближайших вайпов                                             */
  /* ------------------------------------------------------------------ */

  function renderWipeFeed() {
    const wrap = $("#wipeDays");
    if (!wrap) return;
    const now = Date.now();
    const groups = new Map();

    for (const s of DATASET) {
      if (!(s.nextWipe > now)) continue;
      const key = dayKey(s.nextWipe);
      let g = groups.get(key);
      if (!g) {
        g = { key, ts: s.nextWipe, servers: [], types: {} };
        groups.set(key, g);
      }
      g.servers.push(s);
      g.types[s.type] = (g.types[s.type] || 0) + 1;
      if (s.nextWipe < g.ts) g.ts = s.nextWipe;
    }

    const days = [...groups.values()].sort((a, b) => a.ts - b.ts).slice(0, 7);
    if (!days.length) {
      wrap.innerHTML = "";
      return;
    }

    const todayKey = dayKey(now);
    const tomorrowKey = dayKey(now + DAY);

    wrap.innerHTML = days
      .map((g) => {
        const rel =
          g.key === todayKey ? "Сегодня" : g.key === tomorrowKey ? "Завтра" : WEEKDAYS_SHORT[new Date(g.ts).getDay()];
        const top = g.servers
          .slice()
          .sort((a, b) => (b.players || 0) - (a.players || 0))
          .slice(0, 2)
          .map((s) => shortServerName(s.name));
        const more = g.servers.length - top.length;
        const names = top.join(" · ") + (more > 0 ? ` · +${more}` : "");
        const typesHtml = TYPE_ORDER.filter((t) => g.types[t])
          .map(
            (t) =>
              `<span class="day-type t-${TYPES[t].cls}">${g.types[t]} ${esc(TYPES[t].shortLabel)}</span>`
          )
          .join("");
        const active = state.day === g.key;
        return `<button class="day-card${active ? " is-active" : ""}" type="button" data-day="${esc(g.key)}" aria-pressed="${active}">
          <span class="day-week">${esc(rel)}</span>
          <span class="day-date">${esc(fmtDayMonth(g.ts, true))}</span>
          <span class="day-count"><b>${fmt(g.servers.length)}</b> ${plural(g.servers.length, ["сервер", "сервера", "серверов"])}</span>
          <span class="day-breakdown">${typesHtml}</span>
          <span class="day-names">${esc(names)}</span>
        </button>`;
      })
      .join("");
  }

  /* ------------------------------------------------------------------ */
  /*  Карточка сервера                                                   */
  /* ------------------------------------------------------------------ */

  function serverCardHTML(s, now) {
    const net = networkInfo(s.network);
    const fresh = s.lastWipe && now - s.lastWipe >= 0 && now - s.lastWipe < 24 * HOUR;
    const soon = s.nextWipe > now && s.nextWipe - now < 24 * HOUR;
    const past = s.nextWipe && s.nextWipe <= now;

    let status = "";
    if (fresh) {
      status = `<span class="map-status is-fresh">свежий вайп</span>`;
    } else if (soon) {
      status = `<span class="map-status is-soon">скоро вайп</span>`;
    } else if (past) {
      status = `<span class="map-status is-past">вайп прошёл</span>`;
    }

    const pct = s.maxPlayers > 0 ? Math.min(100, Math.round(((Number(s.players) || 0) / s.maxPlayers) * 100)) : 0;
    const prev = s.lastWipe
      ? `прошлый: ${fmtDayMonth(s.lastWipe, true)}`
      : "прошлый вайп неизвестен";

    return `<article class="server-card" data-id="${esc(s.id)}">
      <div class="server-body">
        <div class="server-head">
          <span class="net-badge net-${esc(s.network)}"><i></i>${esc(net.name)}</span>
          ${status}
        </div>
        <h3 class="server-name" title="${esc(s.name)}">${esc(s.name)}</h3>
        <div class="server-meta">
          <span>${esc(regionLabel(s.continent))}</span>
          <i class="meta-dot"></i>
          <span>${esc(s.groupLabel || "без лимита")}</span>
          <i class="meta-dot"></i>
          <span>${esc(modeLabel(s))}</span>
        </div>
        <div class="server-wipe">
          <div class="wipe-info">
            <span class="wipe-caption">Следующий вайп</span>
            <strong class="wipe-date">${esc(fmtWipeDate(s.nextWipe))}</strong>
            <span class="wipe-prev">${esc(prev)}</span>
          </div>
          <div class="wipe-timer">
            <span class="countdown-pill${countdownClass(s.nextWipe, now)}" data-ts="${esc(s.nextWipe)}">${esc(fmtCountdown(s.nextWipe, now))}</span>
            <em>${past ? "вайп прошёл" : "до вайпа"}</em>
          </div>
        </div>
        <div class="server-online">
          <div class="online-head">
            <span>Онлайн <em>на момент сбора</em></span>
            <strong>${fmt(s.players)} / ${fmt(s.maxPlayers)}</strong>
          </div>
          <div class="online-bar"><i style="width:${pct}%"></i></div>
        </div>
      </div>
      <button class="server-open" type="button" data-open-server="${esc(s.id)}" aria-label="Открыть подробности: ${esc(s.name)}"></button>
    </article>`;
  }

  /* ------------------------------------------------------------------ */
  /*  Сетка                                                              */
  /* ------------------------------------------------------------------ */

  function renderGrid() {
    const grid = $("#serverGrid");
    const empty = $("#serversEmpty");
    const loadWrap = $("#loadMoreWrap");
    const loadCount = $("#loadMoreCount");
    const resultCount = $("#resultCount");
    if (!grid) return;

    const all = sortServers(filteredServers());
    const slice = all.slice(0, state.visible);
    const now = Date.now();

    grid.innerHTML = slice.map((s) => serverCardHTML(s, now)).join("");
    grid.hidden = all.length === 0;
    if (empty) empty.hidden = all.length > 0;

    if (resultCount) {
      if (!all.length) {
        resultCount.innerHTML = "<strong>0</strong> серверов";
      } else if (all.length > slice.length) {
        resultCount.innerHTML = `Показано <strong>${fmt(slice.length)}</strong> из ${fmt(all.length)}`;
      } else {
        resultCount.innerHTML = `<strong>${fmt(all.length)}</strong> ${plural(all.length, ["сервер", "сервера", "серверов"])}`;
      }
    }

    if (loadWrap) {
      const remaining = all.length - slice.length;
      loadWrap.hidden = remaining <= 0;
      if (loadCount) loadCount.textContent = remaining > 0 ? `(${fmt(remaining)})` : "";
    }

    updateResetVisibility();
  }

  function updateDynamic() {
    renderChips();
    renderWipeFeed();
    renderGrid();
  }

  function resetFilters() {
    state.search = "";
    state.network = "all";
    state.type = "all";
    state.region = "all";
    state.day = null;
    state.sort = DEFAULT_SORT;
    state.visible = PAGE_SIZE;
    const input = $("#filterSearch");
    if (input) input.value = "";
    const sortSelect = $("#sortSelect");
    if (sortSelect) sortSelect.value = DEFAULT_SORT;
    syncUrl();
    updateDynamic();
  }

  /* ------------------------------------------------------------------ */
  /*  Модальное окно                                                     */
  /* ------------------------------------------------------------------ */

  let lastFocused = null;

  function openModal(html) {
    const modal = $("#modal");
    const content = $("#modalContent");
    if (!modal || !content) return;
    content.innerHTML = html;
    lastFocused = document.activeElement;
    modal.hidden = false;
    document.body.classList.add("is-locked");
    const scroller = $("#modalContent", modal);
    if (scroller) scroller.scrollTop = 0;
    const close = $("#modalClose");
    if (close) close.focus({ preventScroll: true });
    tgShowBackButton(true);
  }

  function closeModal() {
    const modal = $("#modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove("is-locked");
    tgShowBackButton(false);
    if (lastFocused && typeof lastFocused.focus === "function") {
      lastFocused.focus({ preventScroll: true });
    }
    lastFocused = null;
  }

  /* ------------------------------------------------------------------ */
  /*  Детальная карточка сервера                                         */
  /* ------------------------------------------------------------------ */

  function detailModalHTML(s, now) {
    const net = networkInfo(s.network);
    const t = typeInfo(s.type);
    const mapOk = hasMap(s);
    const thumb = mapOk ? safeImg(s.map.thumb) : "";
    const picture = mapOk && thumb ? safeImg(s.map.image) || thumb : "";
    const pct = s.maxPlayers > 0 ? Math.min(100, Math.round(((Number(s.players) || 0) / s.maxPlayers) * 100)) : 0;
    const past = s.nextWipe && s.nextWipe <= now;

    const extraBadges = (Array.isArray(s.extras) ? s.extras : [])
      .map((x) => `<span class="badge badge-soft">${esc(x)}</span>`)
      .join("");

    const monuments = Array.isArray(s.keyMonuments) ? s.keyMonuments : [];
    const monumentsHtml = monuments.length
      ? `<div class="detail-section">
          <span class="eyebrow">Крупные монументы на карте</span>
          <div class="monument-chips">${monuments.map((m) => `<span class="monument-chip">${esc(m)}</span>`).join("")}</div>
        </div>`
      : "";

    const connectHtml = s.connect
      ? `<div class="detail-connect">
          <div>
            <span class="eyebrow">Подключение</span>
            <code>client.connect ${esc(s.connect)}</code>
          </div>
          <button class="btn btn-primary btn-sm" type="button" data-copy-connect="${esc(s.connect)}">
            ${icon("copy")} Скопировать
          </button>
        </div>`
      : "";

    const actions = [];
    if (mapOk && s.map.page && safeHref(s.map.page)) {
      actions.push(
        `<a class="btn btn-ghost btn-sm" href="${esc(safeHref(s.map.page))}" target="_blank" rel="noreferrer">${icon("external")} Карта на RustMaps</a>`
      );
    }
    if (s.rzUrl && safeHref(s.rzUrl)) {
      actions.push(
        `<a class="btn btn-ghost btn-sm" href="${esc(safeHref(s.rzUrl))}" target="_blank" rel="noreferrer">${icon("external")} Статистика на Rustalyzer</a>`
      );
    }
    if (s.sourceUrl && safeHref(s.sourceUrl)) {
      actions.push(
        `<a class="btn btn-ghost btn-sm" href="${esc(safeHref(s.sourceUrl))}" target="_blank" rel="noreferrer">${icon("external")} Открыть на RustLite</a>`
      );
    }

    const scheduleNote = IS_MODDED
      ? "Расписание и онлайн собраны из RustLite на момент обновления данных. Владельцы модифицированных серверов могут менять время вайпа и рейты — проверяй название сервера и Discord проекта."
      : "Время вайпа — по расписанию сети. В дни forced wipe (первый четверг месяца, 19:00 UTC) вайпают все официальные серверы; блюпринты на официальных сетях обычно сбрасываются вместе с forced wipe, если в названии не указано иное.";

    const mapTileValue = mapOk ? esc(mapMetaLabel(s)) : "нет данных";
    const mapTileSub = mapOk
      ? `${esc(s.mapName || "Procedural Map")}${s.seed ? "" : " · seed не опубликован"}`
      : esc(noMapReason(s));

    const mapFigure =
      mapOk && picture
        ? `<div class="detail-map"><img class="detail-map-img" src="${esc(picture)}" data-fallback="${esc(thumb)}" alt="Карта сервера ${esc(s.name)}" loading="lazy" decoding="async" /></div>`
        : "";

    return `<div class="detail-cover${mapOk ? "" : " no-map"}">
        ${mapFigure}
        <div class="detail-cover-content">
          <div class="detail-badges">
            <span class="net-badge net-${esc(s.network)}"><i></i>${esc(net.name)}</span>
            <span class="type-badge t-${esc(t.cls)}">${esc(t.label)}</span>
            ${extraBadges}
          </div>
          <h2 id="modalTitle">${esc(s.name)}</h2>
          <p>${esc(regionLabel(s.continent))} · ${esc(s.groupLabel || "без лимита")} · ${esc(modeLabel(s))}</p>
        </div>
      </div>
      <div class="modal-body detail-body">
        <div class="detail-grid">
          <div class="detail-tile is-accent">
            <span class="eyebrow">Следующий вайп</span>
            <strong>${esc(fmtWipeDate(s.nextWipe))}</strong>
            <span class="countdown-pill${countdownClass(s.nextWipe, now)}" data-ts="${esc(s.nextWipe)}">${esc(fmtCountdown(s.nextWipe, now))}</span>
            <span class="detail-sub">${esc(fmtFullDate(s.nextWipe))}${past ? " · по данным трекера вайп уже прошёл" : ""}</span>
          </div>
          <div class="detail-tile">
            <span class="eyebrow">Прошлый вайп</span>
            <strong>${esc(s.lastWipe ? fmtWipeDate(s.lastWipe) : "—")}</strong>
            <span class="detail-sub">${esc(s.lastWipe ? fmtAgo(s.lastWipe, now) : "нет данных")}</span>
          </div>
          <div class="detail-tile">
            <span class="eyebrow">Тип сервера</span>
            <strong>${esc(t.label)}</strong>
            <span class="detail-sub">${esc(t.desc)}</span>
          </div>
          <div class="detail-tile${mapOk ? "" : " is-muted"}">
            <span class="eyebrow">Карта</span>
            <strong>${mapTileValue}</strong>
            <span class="detail-sub">${mapTileSub}</span>
          </div>
        </div>

        <div class="detail-online-card">
          <div class="online-head">
            <span>Онлайн на момент обновления</span>
            <strong>${fmt(s.players)} / ${fmt(s.maxPlayers)}</strong>
          </div>
          <div class="online-bar"><i style="width:${pct}%"></i></div>
          <p class="detail-sub">Данные собраны ${esc(fmtDateTimeShort(GENERATED_AT))} (твоё локальное время). Текущий онлайн может отличаться.</p>
        </div>

        ${detailNotifyHTML(s)}
        ${monumentsHtml}
        ${connectHtml}

        ${actions.length ? `<div class="detail-actions">${actions.join("")}</div>` : ""}

        <p class="detail-note">${esc(scheduleNote)}</p>
      </div>`;
  }

  function openServer(id) {
    const s = SERVER_BY_ID.get(id);
    if (!s) return;
    openModal(detailModalHTML(s, Date.now()));
  }

  /* ------------------------------------------------------------------ */
  /*  Информационное окно                                                */
  /* ------------------------------------------------------------------ */

  function openInfo() {
    const stamp = fmtFullDate(GENERATED_AT);
    const scope = IS_MODDED ? "модифицированные серверы (Magic Rust, Mirage Rust)" : "официальные серверы (Rustafied, Rustoria, Rusty Moose, Rusticated, Rustopia, Facepunch)";
    const html = `<div class="modal-cover">
        <span class="badge badge-live"><i></i>WIPETRACKER · ${IS_MODDED ? "МОДИФИЦИРОВАННЫЕ" : "ОФИЦИАЛЬНЫЕ"}</span>
        <h2 id="modalTitle">О данных и трекере</h2>
        <p class="modal-sub">Как считается следующий вайп, откуда берутся карты и что значит тип сервера.</p>
      </div>
      <div class="modal-body">
        <div class="info-section">
          <h4>Вайпы и типы серверов</h4>
          <p><strong>Ежемесячный</strong> — карта и блюпринты вайпаются в forced wipe. <strong>Двухнедельный</strong> — карта раз в две недели, блюпринты в forced wipe. <strong>Еженедельный</strong> — карта каждую неделю, блюпринты в forced wipe. Forced wipe у Facepunch проходит в <strong>первый четверг месяца в 19:00 UTC</strong> (22:00 МСК).</p>
          <p>Дата следующего вайпа берётся из расписания сети. Если даты нет или она уже прошла, трекер считает её сам: +7 дней для еженедельных, +14 для двухнедельных, для ежемесячных — ближайший forced wipe.</p>
        </div>
        <div class="info-section">
          <h4>Карты и монументы</h4>
          <p>На главной у каждого сервера показаны название, дата следующего вайпа и онлайн. Открой карточку сервера, чтобы увидеть карту текущего вайпа, seed, размер мира и команду подключения.</p>
          <p>Карта вайпа открывается прямо в карточке сервера. Если RustLite ещё не получил свежую карту после вайпа, показывается заглушка «карта не опубликована» — данные подтянутся при следующем обновлении.</p>
        </div>
        <div class="info-section">
          <h4>Источники и обновление</h4>
          <p>Трекер собран для ${esc(scope)}. Списки серверов, тип расписания, даты вайпов, онлайн, карты и команда подключения — из <strong>RustLite</strong>.</p>
          <p>${
            STATIC_MODE
              ? `Это статическая версия WipeTracker: данные собраны <strong>${esc(stamp)}</strong> (время твоё локальное) и обновляются при пересборке сайта. Онлайн указан на момент сбора и может отличаться от текущего.`
              : `Данные собраны <strong>${esc(stamp)}</strong> (время твоё локальное) и периодически обновляются. Онлайн указан на момент сбора и может отличаться от текущего.`
          }</p>
        </div>
        <div class="info-section">
          <h4>Важно</h4>
          <p>WipeTracker — независимый сервис, <strong>не связанный с Facepunch Studios</strong>. ${
            STATIC_MODE
              ? "Это публичная статическая версия для GitHub Pages: она работает без сервера, а отметки «Забрано» хранятся только в этом браузере."
              : "Доступ к трекеру предоставляется по подписке."
          } На модифицированных серверах расписание и рейты меняют владельцы проектов, поэтому перед игрой сверяйся с названием сервера и Discord.</p>
        </div>
        <div class="modal-support">
          <div>
            <strong>Остались вопросы?</strong>
            <span>Поддержка в Telegram: @eclipsee666</span>
          </div>
          <a class="btn btn-primary btn-sm" href="https://t.me/eclipsee666" target="_blank" rel="noreferrer">Написать</a>
        </div>
      </div>`;
    openModal(html);
  }

  /* ------------------------------------------------------------------ */
  /*  Тикер обратных отсчётов                                            */
  /* ------------------------------------------------------------------ */

  function tick() {
    const now = Date.now();
    $$("[data-ts]").forEach((el) => {
      const ts = Number(el.dataset.ts);
      if (!Number.isFinite(ts)) return;
      const text = fmtCountdown(ts, now);
      if (el.textContent !== text) el.textContent = text;
      if (el.classList.contains("countdown-pill") || el.classList.contains("stat-value")) {
        el.classList.toggle("is-soon", ts > now && ts - now < 24 * HOUR);
        el.classList.toggle("is-past", ts <= now);
      }
    });

    if (state.nearestTs && now >= state.nearestTs) {
      renderQuickStats();
      renderWipeFeed();
      renderGrid();
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Статус и шапка                                                     */
  /* ------------------------------------------------------------------ */

  function renderStatus() {
    const dot = $("#statusDot");
    const text = $("#statusText");
    if (!dot || !text) return;
    const now = Date.now();
    const age = now - GENERATED_AT;
    const stamp = fmtDateTimeShort(GENERATED_AT);
    if (age <= 24 * HOUR) {
      dot.className = "status-dot";
      text.textContent = `Обновлено ${stamp}`;
    } else if (age <= 72 * HOUR) {
      dot.className = "status-dot is-stale";
      text.textContent = `Данные от ${stamp} · возможны изменения`;
    } else {
      dot.className = "status-dot is-old";
      text.textContent = `Данные устарели · ${stamp}`;
    }
    const top = $("#topbarStatus");
    if (top) {
      top.title = `Данные собраны ${fmtFullDate(GENERATED_AT)}. Онлайн и расписание — на момент сбора.`;
    }
  }

  function renderHeaderMeta() {
    const withMap = countMap(DATASET);
    const online = DATASET.reduce((sum, s) => sum + (Number(s.players) || 0), 0);
    const set = (sel, value) => {
      const el = $(sel);
      if (el) el.textContent = value;
    };
    set("#heroServerCount", fmt(DATASET.length));
    set("#heroMapCount", fmt(withMap));
    set("#heroOnlineCount", fmt(online));

    const note = $("#serversNote");
    if (note) {
      const sourcesLabel = Array.isArray(META.sources) && META.sources.length ? META.sources.join(", ") : "RustLite API";
      note.textContent = `Данные собраны ${fmtDateTimeShort(GENERATED_AT)} (время твоё локальное) · ${fmt(DATASET.length)} ${plural(DATASET.length, ["сервер", "сервера", "серверов"])}, ${fmt(withMap)} с картой вайпа · источник: ${sourcesLabel}`;
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Ошибка загрузки данных                                             */
  /* ------------------------------------------------------------------ */

  function renderNoData() {
    const dot = $("#statusDot");
    const text = $("#statusText");
    if (dot) {
      dot.className = "status-dot is-old";
      if (text) text.textContent = "Данные не загружены";
    }
    const note = $("#serversNote");
    if (note) note.textContent = "Сервер не вернул данные серверов. Запусти node scripts/update-data.js на сервере и обнови страницу.";
    const stats = $("#quickStats");
    if (stats) stats.innerHTML = "";
    const feed = $("#wipeDays");
    if (feed) feed.innerHTML = "";
    const grid = $("#serverGrid");
    if (grid) grid.hidden = true;
    const empty = $("#serversEmpty");
    if (empty) {
      empty.hidden = false;
      const title = $("h3", empty);
      const p = $("p", empty);
      if (title) title.textContent = "Нет данных о серверах";
      if (p) p.textContent = "Скрипт обновления ещё не запускался или файл с данными повреждён.";
    }
    const filters = $("#filters");
    if (filters) filters.hidden = true;
    const loadWrap = $("#loadMoreWrap");
    if (loadWrap) loadWrap.hidden = true;
  }

  /* ------------------------------------------------------------------ */
  /*  События                                                            */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    /* Фильтры-чипы */
    const filters = $("#filters");
    if (filters) {
      filters.addEventListener("click", (e) => {
        const chip = e.target.closest(".filter-chip[data-filter]");
        if (!chip) return;
        const filter = chip.dataset.filter;
        const value = chip.dataset.value;
        if (!["network", "type", "region"].includes(filter)) return;
        const current = state[filter] || "all";
        state[filter] = value !== "all" && current === value ? "all" : value;
        state.visible = PAGE_SIZE;
        syncUrl();
        updateDynamic();
      });
    }

    /* Поиск */
    const search = $("#filterSearch");
    if (search) {
      search.addEventListener("input", () => {
        state.search = search.value;
        state.visible = PAGE_SIZE;
        syncUrl();
        updateDynamic();
      });
    }

    /* Сортировка */
    const sortSelect = $("#sortSelect");
    if (sortSelect) {
      sortSelect.addEventListener("change", () => {
        state.sort = SORT_OPTIONS.includes(sortSelect.value) ? sortSelect.value : DEFAULT_SORT;
        state.visible = PAGE_SIZE;
        syncUrl();
        renderGrid();
      });
    }

    /* Сброс фильтров */
    const resetBtn = $("#resetFiltersBtn");
    if (resetBtn) resetBtn.addEventListener("click", resetFilters);

    /* Лента дней */
    const days = $("#wipeDays");
    if (days) {
      days.addEventListener("click", (e) => {
        const card = e.target.closest("[data-day]");
        if (!card) return;
        const key = card.dataset.day;
        state.day = state.day === key ? null : key;
        state.visible = PAGE_SIZE;
        syncUrl();
        updateDynamic();
      });
    }

    /* «Показать ещё» */
    const loadMore = $("#loadMoreBtn");
    if (loadMore) {
      loadMore.addEventListener("click", () => {
        state.visible += PAGE_SIZE;
        renderGrid();
      });
    }

    /* Сетка: открытие сервера */
    const grid = $("#serverGrid");
    if (grid) {
      grid.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-open-server]");
        if (!btn) return;
        openServer(btn.dataset.openServer);
      });
    }

    // Большая картинка карты в модалке: если внешняя не загрузилась — локальное превью.
    document.addEventListener(
      "error",
      (e) => {
        const img = e.target;
        if (img && img.tagName === "IMG" && img.classList && img.classList.contains("detail-map-img")) {
          const fb = img.dataset.fallback;
          if (fb && img.getAttribute("src") !== fb) img.src = fb;
        }
      },
      true
    );

    /* Общие клики */
    document.addEventListener("click", async (e) => {
      /* Кнопка «Проверить доступ» / «Повторить» на экране-заглушке */
      const gateRetry = e.target.closest("[data-gate-retry]");
      if (gateRetry) {
        startAuthFlow();
        return;
      }

      /* Кнопка «Сообщить о вайпе» / «Оповещение включено» в карточке сервера */
      const notifyBtn = e.target.closest("[data-notify-toggle]");
      if (notifyBtn) {
        await toggleWipeNotify(notifyBtn.dataset.notifyToggle);
        return;
      }

      /* Внешние ссылки внутри Telegram открываем через нативный браузер Telegram */
      if (inTelegram()) {
        const link = e.target.closest("a[href]");
        const href = link ? link.getAttribute("href") || "" : "";
        if (/^https?:\/\//i.test(href)) {
          e.preventDefault();
          try {
            if (/^https?:\/\/(t\.me|telegram\.me)\//i.test(href) && typeof tgApp.openTelegramLink === "function") {
              tgApp.openTelegramLink(href);
            } else if (typeof tgApp.openLink === "function") {
              tgApp.openLink(href);
            } else {
              window.open(href, "_blank", "noreferrer");
            }
          } catch (err) {
            window.open(href, "_blank", "noreferrer");
          }
          return;
        }
      }

      const reset = e.target.closest("[data-reset-filters]");
      if (reset) {
        resetFilters();
        return;
      }

      const scrollBtn = e.target.closest("[data-scroll-to]");
      if (scrollBtn) {
        const target = document.getElementById(scrollBtn.dataset.scrollTo);
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }

      const copyConnect = e.target.closest("[data-copy-connect]");
      if (copyConnect) {
        const ok = await copyText(`client.connect ${copyConnect.dataset.copyConnect}`);
        haptic(ok ? "success" : "error");
        toast(ok ? "Команда подключения скопирована" : "Не удалось скопировать — попробуй ещё раз");
      }
    });

    /* Шапка */
    const infoBtn = $("#infoBtn");
    if (infoBtn) infoBtn.addEventListener("click", openInfo);

    /* Модальное окно */
    const modal = $("#modal");
    const modalClose = $("#modalClose");
    if (modalClose) modalClose.addEventListener("click", closeModal);
    if (modal) {
      modal.addEventListener("click", (e) => {
        if (e.target.closest("[data-close-modal]")) closeModal();
      });
    }
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeModal();
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Авторизация через Telegram и загрузка данных с бэкенда             */
  /* ------------------------------------------------------------------ */

  let authToken = "";
  let authUser = null;
  let authAccess = null;
  let authInFlight = false;
  let appStarted = false;
  let hiddenByGate = [];
  let notifySubs = new Set(); // id серверов, по которым пользователь получает оповещения о вайпе

  function apiUrl(path) {
    return API_BASE + path;
  }

  function getInitData() {
    try {
      const tg = getTelegramWebApp();
      return tg && tg.initData ? String(tg.initData) : "";
    } catch (err) {
      return "";
    }
  }

  function waitForTelegram(maxMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        const tg = getTelegramWebApp();
        if ((tg && tg.initData) || Date.now() - started >= maxMs) {
          resolve(tg);
          return;
        }
        setTimeout(check, 80);
      };
      check();
    });
  }

  async function apiFetch(path, options) {
    const res = await fetch(apiUrl(path), options);
    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      data = null;
    }
    return { status: res.status, ok: res.ok, data };
  }

  function restoreFromGate() {
    const gate = document.getElementById("gate");
    if (gate) gate.remove();
    hiddenByGate.forEach((el) => {
      el.hidden = false;
    });
    hiddenByGate = [];
  }

  function setStatusForGate(text, dotClass) {
    const dot = $("#statusDot");
    const label = $("#statusText");
    if (dot) dot.className = dotClass;
    if (label) label.textContent = text;
  }

  function renderGate(reason, access) {
    const page = $(".page");
    if (!page) return;
    const existing = document.getElementById("gate");
    if (existing) existing.remove();
    else {
      hiddenByGate = Array.from(page.children);
      hiddenByGate.forEach((el) => {
        el.hidden = true;
      });
    }

    let title = "";
    let text = "";
    let actions = "";

    if (reason === "no_telegram") {
      title = "Открой WipeTracker в Telegram";
      text =
        "Трекер работает как Mini App внутри Telegram, а данные серверов доступны только подписчикам. Открой бота @WipeTracker_bot и нажми кнопку «Открыть WipeTracker».";
      actions = `<a class="btn btn-primary" href="https://t.me/WipeTracker_bot" target="_blank" rel="noreferrer">Открыть бота @WipeTracker_bot</a>`;
      setStatusForGate("Откройте в Telegram", "status-dot is-stale");
    } else if (reason === "subscription") {
      const expired = access && access.expiredAt;
      title = "Нужна подписка";
      text =
        (expired ? `Подписка закончилась ${fmtWipeDate(expired)}. ` : "") +
        "Доступ к данным серверов — по подписке: 150 ⭐ за 30 дней. Оформи или продли её в боте @WipeTracker_bot, затем нажми «Проверить доступ».";
      actions = `<a class="btn btn-primary" href="https://t.me/WipeTracker_bot" target="_blank" rel="noreferrer">Оформить в @WipeTracker_bot</a><button class="btn btn-ghost" type="button" data-gate-retry>Проверить доступ</button>`;
      setStatusForGate("Нужна подписка", "status-dot is-old");
    } else if (reason === "telegram_failed") {
      title = "Не удалось подключиться к Telegram";
      text = "Переоткрой Mini App. Если не помогает — проверь интернет и нажми «Повторить».";
      actions = `<button class="btn btn-primary" type="button" data-gate-retry>Повторить</button>`;
      setStatusForGate("Нет связи с Telegram", "status-dot is-old");
    } else if (reason === "expired" || reason === "auth_failed") {
      title = "Сессия устарела";
      text = "Переоткрой Mini App из Telegram или нажми «Повторить».";
      actions = `<button class="btn btn-primary" type="button" data-gate-retry>Повторить</button>`;
      setStatusForGate("Сессия устарела", "status-dot is-old");
    } else {
      title = "Нет связи с сервером";
      text = "Не удалось связаться с сервером трекера. Проверь интернет и попробуй ещё раз.";
      actions = `<button class="btn btn-primary" type="button" data-gate-retry>Повторить</button>`;
      setStatusForGate("Нет связи с сервером", "status-dot is-old");
    }

    const gate = document.createElement("section");
    gate.className = "gate";
    gate.id = "gate";
    gate.innerHTML = `<span class="eyebrow"><b>WipeTracker</b> Доступ к трекеру</span>
      <h1>${esc(title)}</h1>
      <p>${esc(text)}</p>
      <div class="gate-actions">${actions}</div>
      <p class="gate-note">Поддержка: @eclipsee666 · Доступ по подписке 150 ⭐ / 30 дней</p>`;
    page.insertBefore(gate, page.firstChild);
  }

  async function loadDataAfterAuth() {
    let resp;
    try {
      resp = await apiFetch("/api/data", { headers: { Authorization: `Bearer ${authToken}` } });
    } catch (err) {
      renderGate("network");
      return;
    }
    if (resp.status === 401) {
      renderGate("auth_failed");
      return;
    }
    if (resp.status === 403) {
      const access = (resp.data && resp.data.access) || authAccess || {};
      renderGate("subscription", access);
      return;
    }
    if (!resp.ok || !resp.data) {
      renderGate("network");
      return;
    }
    // Список серверов, по которым уже включены оповещения о вайпе
    try {
      const nResp = await apiFetch("/api/notify", { headers: { Authorization: `Bearer ${authToken}` } });
      if (nResp.ok && nResp.data && Array.isArray(nResp.data.servers)) {
        notifySubs = new Set(nResp.data.servers);
      }
    } catch (err) {
      /* не критично: список оповещений подтянется при следующем открытии */
    }
    applyData(resp.data);
    if (!DATA_OK) {
      restoreFromGate();
      renderNoData();
      return;
    }
    restoreFromGate();
    setupApp();
  }

  /* ------------------------------------------------------------------ */
  /*  Оповещения о вайпе (кнопка в карточке сервера)                     */
  /* ------------------------------------------------------------------ */

  function notifyButtonHTML(serverId) {
    const on = notifySubs.has(serverId);
    return on
      ? `<button class="btn btn-primary btn-sm btn-notify is-on" type="button" data-notify-toggle="${esc(serverId)}" aria-pressed="true">🔕 Оповещение включено</button>`
      : `<button class="btn btn-ghost btn-sm btn-notify" type="button" data-notify-toggle="${esc(serverId)}" aria-pressed="false">🔔 Сообщить о вайпе</button>`;
  }

  function detailNotifyHTML(s) {
    // В статической сборке нет бэкенда и бота-отправителя — блок не показываем.
    if (STATIC_MODE) return "";
    return `<div class="detail-notify">
        <div>
          <span class="eyebrow">Оповещение о вайпе</span>
          <p class="detail-sub">Пришлю сообщение в Telegram, когда на этом сервере произойдёт вайп.</p>
        </div>
        ${notifyButtonHTML(s.id)}
      </div>`;
  }

  async function toggleWipeNotify(serverId) {
    if (!authToken || !serverId) return;
    let resp;
    try {
      resp = await apiFetch("/api/notify", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ serverId })
      });
    } catch (err) {
      resp = null;
    }
    if (!resp) {
      toast("Не удалось связаться с сервером — попробуй ещё раз");
      return;
    }
    if (resp.status === 401) {
      closeModal();
      renderGate("auth_failed");
      return;
    }
    if (resp.status === 403) {
      const access = (resp.data && resp.data.access) || authAccess || {};
      closeModal();
      renderGate("subscription", access);
      return;
    }
    if (!resp.ok || !resp.data || !resp.data.ok) {
      toast("Не удалось изменить оповещение — попробуй ещё раз");
      return;
    }
    if (Array.isArray(resp.data.servers)) notifySubs = new Set(resp.data.servers);
    else if (resp.data.subscribed) notifySubs.add(serverId);
    else notifySubs.delete(serverId);
    const on = notifySubs.has(serverId);
    $$("[data-notify-toggle]").forEach((el) => {
      if (el.dataset.notifyToggle !== serverId) return;
      el.classList.toggle("btn-primary", on);
      el.classList.toggle("btn-ghost", !on);
      el.classList.toggle("is-on", on);
      el.setAttribute("aria-pressed", on ? "true" : "false");
      el.textContent = on ? "🔕 Оповещение включено" : "🔔 Сообщить о вайпе";
    });
    haptic("success");
    toast(on ? "Оповещение включено — напишу, когда сервер вайпнется" : "Оповещение отключено");
  }

  async function startAuthFlow() {
    if (authInFlight) return;
    authInFlight = true;
    const gate = document.getElementById("gate");
    if (gate) {
      const retry = gate.querySelector("[data-gate-retry]");
      if (retry) {
        retry.disabled = true;
        retry.textContent = "Проверяем…";
      }
    }
    try {
      if (TG_EXPECTED) await waitForTelegram(3500);
      const initData = getInitData();
      if (!initData) {
        renderGate(TG_EXPECTED ? "telegram_failed" : "no_telegram");
        return;
      }
      let auth;
      try {
        auth = await apiFetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData })
        });
      } catch (err) {
        renderGate("network");
        return;
      }
      if (!auth.ok || !auth.data || !auth.data.ok) {
        const code = auth.data && auth.data.error;
        if (code === "init_data_expired") renderGate("expired");
        else if (code === "invalid_init_data") renderGate("auth_failed");
        else renderGate("network");
        return;
      }
      authToken = auth.data.token;
      authUser = auth.data.user || null;
      authAccess = auth.data.access || null;
      await loadDataAfterAuth();
    } finally {
      authInFlight = false;
    }
  }

  function setupApp() {
    if (appStarted) return;
    appStarted = true;

    readUrlState();

    const search = $("#filterSearch");
    if (search) search.value = state.search;
    const sortSelect = $("#sortSelect");
    if (sortSelect) sortSelect.value = state.sort;

    renderHeaderMeta();
    renderStatus();
    renderChips();

    renderQuickStats();
    renderWipeFeed();
    renderGrid();
    tick();

    setInterval(tick, 1000);
  }

  /* ------------------------------------------------------------------ */
  /*  Инициализация                                                      */
  /* ------------------------------------------------------------------ */

  function init() {
    initTheme();
    initTelegramIntegration();
    bindEvents();
    if (STATIC_MODE) startStatic();
    else startAuthFlow();
  }

  /* ------------------------------------------------------------------ */
  /*  Статический режим (GitHub Pages): данные из servers-data.js        */
  /* ------------------------------------------------------------------ */

  function loadStaticScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = false;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Не удалось загрузить " + src));
      document.head.appendChild(script);
    });
  }

  async function startStatic() {
    try {
      await loadStaticScript(`servers-data.js?v=${encodeURIComponent(STATIC_BUILD)}`);
    } catch (err) {
      applyData(null);
      renderNoData();
      return;
    }
    applyData(window.WIPETRACKER_DATA || null);
    if (!DATA_OK) {
      renderNoData();
      return;
    }
    restoreFromGate();
    setupApp();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
