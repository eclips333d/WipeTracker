/* ------------------------------------------------------------------ */
/*  WipeTracker Drops — Twitch-дропсы Rust                              */
/*  Лента раундов и кампаний, награды, отметки «Забрано», цены FunPay.  */
/*  Обычный режим: данные приходят с бэкенда WipeTracker после          */
/*  проверки подписки (или админа) — см. server/server.js.              */
/*  Статический режим (GitHub Pages): снимок drops-data.js, отметки     */
/*  «Забрано» сохраняются в localStorage этого браузера.                */
/* ------------------------------------------------------------------ */

(() => {
  "use strict";

  const API_BASE = String(window.WIPETRACKER_API || "").replace(/\/+$/, "");
  const STATIC_MODE = window.WIPETRACKER_STATIC === true;
  const STATIC_BUILD = String(window.WIPETRACKER_STATIC_BUILD || "1");
  const STATIC_CLAIMS_KEY = "wipetracker:drops:claims:v1";
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const THEME_KEY = "wipetracker:theme";
  const THEME_COLOR = { dark: "#0f0f0e", light: "#f2f0e9" };
  const HAPTICS_KEY = "wipetracker:drops:haptics";

  const FUNPAY_SECTION_URL = "https://funpay.com/lots/1747/";
  const FUNPAY_TTL = 10 * 60 * 1000;
  const PAGE_SIZE = 12;
  const STATE_POLL_MS = 60 * 1000;
  const NEW_BADGE_MS = 5 * 24 * 60 * 60 * 1000;

  const TG_EXPECTED = window.__WT_TG_EXPECTED === true;
  const TG_EVENT = "wt:telegram-ready";
  let tgApp = null;
  let tgBackBound = false;

  const S = {
    data: null,
    tab: "all",
    query: "",
    limit: PAGE_SIZE,
    details: new Map(),
    openKey: null,
    modalKind: null,
    funpay: { key: null, status: "idle", round: null, at: 0 },
    ready: false,
    statusSig: ""
  };

  let authToken = "";
  let authUser = null;
  let authAccess = null;
  let authInFlight = false;
  let appStarted = false;
  let hiddenByGate = [];
  let checking = false;
  let pendingClaims = 0;

  const pendingKeys = new Map();

  let prefs = loadPrefs();
  let staticSnapshot = null;
  let staticClaims = {};

  /* ------------------------------------------------------------------ */
  /*  Хелперы                                                            */
  /* ------------------------------------------------------------------ */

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
  const pad2 = (n) => String(n).padStart(2, "0");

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

  function safeHref(url, fallback = "") {
    const u = String(url || "");
    return /^https?:\/\//i.test(u) ? u : fallback;
  }

  function safeImg(url) {
    const u = String(url || "");
    return /^https?:\/\//i.test(u) ? u : "";
  }

  function plural(n, forms) {
    const abs = Math.abs(Math.round(Number(n) || 0)) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return forms[2];
    if (last > 1 && last < 5) return forms[1];
    if (last === 1) return forms[0];
    return forms[2];
  }

  function pluralize(n, one, few, many) {
    return `${Math.max(0, Math.round(Number(n) || 0))} ${plural(n, [one, few, many])}`;
  }

  function compactNumber(value) {
    const n = Number(value) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(".0", "")} млн`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(".0", "")} тыс`;
    return String(n);
  }

  function formatMinutes(minutes) {
    const value = Math.max(0, Math.round(Number(minutes) || 0));
    if (value <= 0) return "без просмотра";
    if (value < 60) return `${value} мин`;
    const hours = Math.floor(value / 60);
    const rest = value % 60;
    return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
  }

  function dateParts(ts) {
    const date = new Date(ts);
    return {
      day: date.getDate(),
      month: date.getMonth(),
      year: date.getFullYear(),
      hours: pad2(date.getHours()),
      minutes: pad2(date.getMinutes())
    };
  }

  function formatDay(ts, withYear = false) {
    if (!ts) return "—";
    const { day, month, year } = dateParts(ts);
    return `${day} ${MONTHS_SHORT[month]}${withYear ? ` ${year}` : ""}`;
  }

  function formatFullDate(ts) {
    if (!ts) return "—";
    const { day, month, year, hours, minutes } = dateParts(ts);
    return `${day} ${MONTHS_GEN[month]} ${year}, ${hours}:${minutes}`;
  }

  function formatDateTime(ts) {
    if (!ts) return "—";
    const { day, month, hours, minutes } = dateParts(ts);
    return `${day} ${MONTHS_SHORT[month]}, ${hours}:${minutes}`;
  }

  function formatRange(start, end) {
    if (!start && !end) return "Даты не указаны";
    if (!start) return `до ${formatDay(end, true)}`;
    if (!end) return `с ${formatDay(start, true)}`;
    const a = new Date(start);
    const b = new Date(end);
    const year = b.getFullYear() !== new Date().getFullYear() ? ` ${b.getFullYear()}` : "";
    if (a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear()) {
      return `${a.getDate()}–${b.getDate()} ${MONTHS_SHORT[b.getMonth()]}${year}`;
    }
    return `${formatDay(start)} — ${formatDay(end)}${year}`;
  }

  function timeAgo(ts) {
    if (!ts) return "";
    const diff = Date.now() - ts;
    if (diff < 0) return "скоро";
    if (diff < 60 * 1000) return "только что";
    if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} мин назад`;
    if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} ч назад`;
    if (diff < 7 * 24 * 60 * 60 * 1000) return `${Math.floor(diff / 86400000)} дн назад`;
    return formatDay(ts);
  }

  function timeLeft(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "меньше минуты";
    const totalMinutes = Math.floor(ms / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days >= 1) return `${days} ${plural(days, ["день", "дня", "дней"])}${hours > 0 ? ` ${hours} ч` : ""}`;
    if (hours >= 1) return `${hours} ч ${minutes} мин`;
    return `${Math.max(1, minutes)} мин`;
  }

  function formatRub(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "";
    const integer = Math.abs(n - Math.round(n)) < 0.005;
    return `${n.toLocaleString("ru-RU", {
      minimumFractionDigits: integer ? 0 : 2,
      maximumFractionDigits: 2
    })} ₽`;
  }

  function toast(message) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("is-visible");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove("is-visible"), 2600);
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
  /*  Настройки (виброотклик)                                            */
  /* ------------------------------------------------------------------ */

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(HAPTICS_KEY) || "{}");
      return { haptics: raw && raw.haptics === false ? false : true };
    } catch (err) {
      return { haptics: true };
    }
  }

  function savePrefs(patch) {
    prefs = { ...prefs, ...patch };
    try {
      localStorage.setItem(HAPTICS_KEY, JSON.stringify(prefs));
    } catch (err) {
      /* ignore */
    }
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
    if (!prefs.haptics || !inTelegram() || !tgApp.HapticFeedback) return;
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
    if (!inTelegram() || !tgApp || !tgApp.BackButton) return;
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

  function openExternal(url) {
    if (inTelegram() && tgApp) {
      try {
        if (/^https?:\/\/(t\.me|telegram\.me)\//i.test(url) && typeof tgApp.openTelegramLink === "function") {
          tgApp.openTelegramLink(url);
          return;
        }
        if (typeof tgApp.openLink === "function") {
          tgApp.openLink(url);
          return;
        }
      } catch (err) {
        /* fallthrough */
      }
    }
    window.open(url, "_blank", "noreferrer");
  }

  /* ------------------------------------------------------------------ */
  /*  Состояние дропсов и отметки                                        */
  /* ------------------------------------------------------------------ */

  function roundStatus(round) {
    if (round.status === "ended") return "ended";
    const now = Date.now();
    if (round.endsAt && now > round.endsAt) return "ended";
    if (round.startsAt && now < round.startsAt) return "upcoming";
    return round.status === "upcoming" ? "upcoming" : "live";
  }

  function campaignStatus(campaign) {
    if (campaign.status === "ended") return "ended";
    const now = Date.now();
    if (campaign.endsAt && now > campaign.endsAt) return "ended";
    if (campaign.startsAt && now < campaign.startsAt) return "upcoming";
    return campaign.status === "upcoming" ? "upcoming" : "live";
  }

  function statusBadge(status) {
    const kind = status === "live" ? "live" : status === "upcoming" ? "upcoming" : "ended";
    const label = status === "live" ? "LIVE" : status === "upcoming" ? "СКОРО" : "ЗАВЕРШЁН";
    return `<span class="status-badge is-${kind}">${status === "live" ? "<i></i>" : ""}${label}</span>`;
  }

  function claimedMap(key) {
    return (S.data && S.data.claimed && S.data.claimed[key]) || {};
  }

  function claimCount(key) {
    return Object.keys(claimedMap(key)).length;
  }

  function isClaimed(key, id) {
    return Boolean(S.data && S.data.claimed && S.data.claimed[key] && S.data.claimed[key][id]);
  }

  function applyLocalClaim(key, id, claimed) {
    if (!S.data) return;
    if (!S.data.claimed || typeof S.data.claimed !== "object") S.data.claimed = {};
    if (claimed) {
      if (!S.data.claimed[key] || typeof S.data.claimed[key] !== "object") S.data.claimed[key] = {};
      S.data.claimed[key][id] = Date.now();
    } else if (S.data.claimed[key]) {
      delete S.data.claimed[key][id];
      if (!Object.keys(S.data.claimed[key]).length) delete S.data.claimed[key];
    }
  }

  function applyLocalClaims(key, ids, claimed) {
    for (const id of ids) applyLocalClaim(key, id, claimed);
  }

  function syncClaimsFromServer(key, map) {
    if (!S.data) return;
    if (!S.data.claimed || typeof S.data.claimed !== "object") S.data.claimed = {};
    if (map && typeof map === "object" && Object.keys(map).length) {
      S.data.claimed[key] = { ...map };
    } else {
      delete S.data.claimed[key];
    }
  }

  function claimedTotal() {
    const claimed = (S.data && S.data.claimed) || {};
    return Object.values(claimed).reduce(
      (sum, map) => sum + (map && typeof map === "object" ? Object.keys(map).length : 0),
      0
    );
  }

  /* ------------------------------------------------------------------ */
  /*  Рейтинг ивентов                                                    */
  /* ------------------------------------------------------------------ */

  function rankedRounds() {
    const rounds = ((S.data && S.data.rounds) || []).map((round) => ({
      ...round,
      liveStatus: roundStatus(round)
    }));
    const rank = { live: 0, upcoming: 1, ended: 2 };
    return rounds.sort((a, b) => {
      const ra = rank[a.liveStatus] ?? 3;
      const rb = rank[b.liveStatus] ?? 3;
      if (ra !== rb) return ra - rb;
      if (a.liveStatus === "ended") return (b.endsAt || 0) - (a.endsAt || 0);
      return (a.startsAt || 0) - (b.startsAt || 0);
    });
  }

  function activeCampaigns() {
    return ((S.data && S.data.campaigns) || [])
      .map((campaign) => ({ ...campaign, liveStatus: campaignStatus(campaign) }))
      .filter((campaign) => campaign.liveStatus !== "ended");
  }

  function featuredEvent() {
    const campaigns = activeCampaigns();
    const rounds = rankedRounds();
    const liveCampaign = campaigns.find((c) => c.liveStatus === "live");
    if (liveCampaign) return { kind: "campaign", item: liveCampaign, state: "live" };
    const liveRound = rounds.find((r) => r.liveStatus === "live");
    if (liveRound) return { kind: "round", item: liveRound, state: "live" };
    const upcomingCampaign = campaigns.find((c) => c.liveStatus === "upcoming");
    if (upcomingCampaign) return { kind: "campaign", item: upcomingCampaign, state: "upcoming" };
    const upcomingRound = rounds.find((r) => r.liveStatus === "upcoming");
    if (upcomingRound) return { kind: "round", item: upcomingRound, state: "upcoming" };
    return { kind: "round", item: null, state: "empty" };
  }

  function heroSignHtml() {
    return `<div class="hero-sign" aria-hidden="true"><span class="hero-sign-label">Made by</span><span class="hero-sign-name">eclips333d</span></div>`;
  }

  function heroChip(iconName, html) {
    return `<span class="drops-chip">${icon(iconName)} ${html}</span>`;
  }

  function renderHero() {
    const hero = $("#hero");
    if (!hero || !S.data) return;
    const featured = featuredEvent();

    if (!featured.item) {
      hero.innerHTML = `
        <div class="hero-inner">
          <span class="eyebrow"><b>WipeTracker</b> Twitch Drops</span>
          <div class="drops-hero-top">
            ${statusBadge("ended").replace("ЗАВЕРШЁН", "RUST DROPS")}
            <span class="drops-hero-kicker">WipeTracker · Twitch Drops · Rust</span>
          </div>
          <h1 class="hero-title">Сейчас дропсов нет</h1>
          <p class="hero-desc">WipeTracker следит за Twitch Drops Rust. Как только Facepunch анонсирует новый раунд или кампанию, они сразу появятся здесь.</p>
          <div class="hero-actions">
            <a class="btn btn-primary" href="https://twitch.facepunch.com/" target="_blank" rel="noreferrer">${icon("external")} twitch.facepunch.com</a>
            <button class="btn btn-ghost" type="button" data-check-now>${icon("refresh")} Проверить сейчас</button>
          </div>
        </div>
        ${heroSignHtml()}`;
      return;
    }

    const { item, kind, state } = featured;
    const desc =
      kind === "campaign"
        ? item.description || "Официальная Twitch-кампания для Rust."
        : item.subtitle || "Официальный раунд Twitch Drops для Rust.";
    const link =
      kind === "campaign"
        ? safeHref(item.detailsUrl, "https://www.twitch.tv/drops/campaigns")
        : safeHref(item.sourceUrl, "https://twitch.facepunch.com/");
    const total =
      kind === "campaign" ? (item.rewards || []).length : item.totalRewards || item.skinsCount || 0;
    const claimed = claimCount(item.key);
    const countdownTs = state === "upcoming" ? item.startsAt : item.endsAt;
    const prefix = state === "upcoming" ? "старт через" : "до конца";

    const chips = [];
    if (countdownTs) {
      chips.push(
        heroChip(
          "clock",
          `${prefix} <strong data-countdown="${esc(countdownTs)}">${esc(timeLeft(countdownTs - Date.now()))}</strong>`
        )
      );
    }
    chips.push(heroChip("calendar", esc(formatRange(item.startsAt, item.endsAt))));
    if (total) chips.push(heroChip("gift", esc(pluralize(total, "награда", "награды", "наград"))));
    if (claimed) {
      chips.push(heroChip("check", `<strong>${claimed}</strong> / ${total || "?"} забрано`));
    }

    hero.innerHTML = `
      <div class="hero-inner">
        <span class="eyebrow"><b>WipeTracker</b> Twitch Drops</span>
        <div class="drops-hero-top">
          ${statusBadge(state)}
          <span class="drops-hero-kicker">WipeTracker · ${kind === "campaign" ? "Кампания Twitch" : "Раунд Twitch Drops"}</span>
        </div>
        <h1 class="hero-title">${esc(item.name)}</h1>
        <p class="hero-desc">${esc(desc)}</p>
        <div class="drops-hero-meta">${chips.join("")}</div>
        <div class="hero-actions">
          <button class="btn btn-primary" type="button" data-open="${esc(item.key)}">Смотреть награды <span aria-hidden="true">→</span></button>
          <a class="btn btn-ghost" href="${esc(link)}" target="_blank" rel="noreferrer">${icon("external")} Открыть Twitch</a>
        </div>
      </div>
      ${heroSignHtml()}`;
  }

  function renderStats() {
    const wrap = $("#quickStats");
    if (!wrap || !S.data) return;
    const nextCheck = (S.data.meta && S.data.meta.nextCheck) || 0;
    const claimed = claimedTotal();
    const liveRounds = ((S.data && S.data.rounds) || []).filter((round) => roundStatus(round) === "live").length;
    const liveCampaigns = activeCampaigns().filter((campaign) => campaign.liveStatus === "live").length;
    const upcoming =
      ((S.data && S.data.rounds) || []).filter((round) => roundStatus(round) === "upcoming").length +
      activeCampaigns().filter((campaign) => campaign.liveStatus === "upcoming").length;
    const liveTotal = liveRounds + liveCampaigns;
    const nextCheckItem = STATIC_MODE
      ? {
          value: esc(formatDay((S.data.meta && (S.data.meta.lastSuccess || S.data.meta.sourceGeneratedAt)) || Date.now())),
          label: "дата статического снимка"
        }
      : {
          value: `<span id="nextCheckValue" data-countdown="${esc(nextCheck)}">${
            nextCheck ? esc(timeLeft(nextCheck - Date.now())) : "—"
          }</span>`,
          label: "до следующей проверки"
        };
    const items = [
      {
        value: String(liveTotal),
        label: plural(liveTotal, ["активный ивент", "активных ивента", "активных ивентов"])
      },
      {
        value: String(upcoming),
        label: "скоро начнётся"
      },
      {
        value: String(claimed),
        label: plural(claimed, ["награда забрана", "награды забрано", "наград забрано"])
      },
      nextCheckItem
    ];
    wrap.innerHTML = items
      .map(
        (item) => `
        <div class="stat">
          <div class="stat-value">${item.value}</div>
          <div class="stat-label">${esc(item.label)}</div>
        </div>`
      )
      .join("");
  }

  function renderCampaigns() {
    const block = $("#campaignsBlock");
    const grid = $("#campaignGrid");
    if (!block || !grid || !S.data) return;
    const campaigns = activeCampaigns();
    if (!campaigns.length) {
      block.hidden = true;
      grid.innerHTML = "";
      return;
    }
    block.hidden = false;
    grid.innerHTML = campaigns
      .map((campaign) => {
        const total = (campaign.rewards || []).length;
        const claimed = claimCount(campaign.key);
        const image = safeImg(campaign.image);
        return `
          <article class="campaign-card" data-open="${esc(campaign.key)}" role="button" tabindex="0" aria-label="Открыть кампанию ${esc(campaign.name)}">
            <div class="campaign-media${image ? "" : " is-empty"}">
              ${image ? `<img src="${esc(image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"/>` : ""}
              <div class="round-badge">${statusBadge(campaign.liveStatus)}</div>
            </div>
            <div class="campaign-body">
              <div class="campaign-topline">
                <span class="campaign-kicker">Кампания · ${esc(campaign.owner || "Twitch")}</span>
                ${total ? `<span class="campaign-progress">${claimed}/${total}</span>` : ""}
              </div>
              <h3>${esc(campaign.name)}</h3>
              ${campaign.description ? `<p class="campaign-desc">${esc(campaign.description)}</p>` : ""}
              <div class="campaign-foot">
                <span>${icon("gift")} ${esc(pluralize(total, "награда", "награды", "наград"))}</span>
                <span>${icon("calendar")} ${esc(formatRange(campaign.startsAt, campaign.endsAt))}</span>
              </div>
            </div>
          </article>`;
      })
      .join("");
  }

  function cardTemplate(item, kind = "round") {
    const total =
      kind === "campaign" ? (item.rewards || []).length : item.totalRewards || item.skinsCount || 0;
    const claimed = claimCount(item.key);
    const isNew =
      kind === "round" &&
      item.liveStatus !== "ended" &&
      item.firstSeenAt &&
      Date.now() - item.firstSeenAt < NEW_BADGE_MS;
    const percent = total ? Math.min(100, Math.round((claimed / total) * 100)) : 0;
    const kicker =
      kind === "campaign" ? `Кампания · ${item.owner || "Twitch"}` : `Раунд #${item.number} · Twitch`;
    const rewardWord =
      kind === "campaign"
        ? pluralize(total, "награда", "награды", "наград")
        : pluralize(total, "скин", "скина", "скинов");
    const image = safeImg(item.image);
    return `
      <article class="round-card" data-open="${esc(item.key)}" data-card="${esc(item.key)}" role="button" tabindex="0" aria-label="Открыть ${esc(item.name)}">
        <div class="round-media${image ? "" : " is-empty"}">
          ${image ? `<img src="${esc(image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"/>` : ""}
          <div class="round-badge">${statusBadge(item.liveStatus)}</div>
          ${isNew ? `<span class="round-new">new</span>` : ""}
          ${total ? `<span class="round-skins">${icon("gift")} ${esc(rewardWord)}</span>` : ""}
        </div>
        <div class="round-body">
          <div class="round-kicker">${esc(kicker)}</div>
          <h3>${esc(item.name)}</h3>
          ${item.subtitle ? `<div class="round-sub">${esc(item.subtitle)}</div>` : ""}
          <div class="round-foot">
            <span class="round-date">${icon("calendar")} ${esc(formatRange(item.startsAt, item.endsAt))}</span>
            ${
              total
                ? `<span class="round-progress" title="Забрано ${claimed} из ${total}">
                    <span class="progress-track"><i style="width:${percent}%"></i></span>
                    <span class="progress-text${claimed >= total ? " is-done" : ""}">${claimed}/${total}</span>
                  </span>`
                : ""
            }
          </div>
        </div>
      </article>`;
  }

  function filteredRounds() {
    if (!S.data) return [];
    let rounds = rankedRounds();
    const query = S.query.trim().toLowerCase();

    if (S.tab === "live") rounds = rounds.filter((r) => r.liveStatus === "live");
    else if (S.tab === "upcoming") rounds = rounds.filter((r) => r.liveStatus === "upcoming");
    else if (S.tab === "ended") rounds = rounds.filter((r) => r.liveStatus === "ended");
    else if (S.tab === "claimed") rounds = rounds.filter((r) => claimCount(r.key) > 0);

    if (query) {
      rounds = rounds.filter((round) => {
        const haystack = `${round.name} ${round.subtitle || ""} #${round.number}`.toLowerCase();
        return haystack.includes(query);
      });
    }
    return rounds;
  }

  function campaignAsCard(campaign) {
    return {
      ...campaign,
      kind: "campaign",
      liveStatus: campaign.liveStatus || campaignStatus(campaign),
      subtitle: "",
      number: 0
    };
  }

  function feedCampaigns() {
    if (!S.data) return [];
    const campaigns = activeCampaigns();
    const query = S.query.trim().toLowerCase();
    let list = [];
    if (S.tab === "live") list = campaigns.filter((c) => c.liveStatus === "live");
    else if (S.tab === "upcoming") list = campaigns.filter((c) => c.liveStatus === "upcoming");
    else if (S.tab === "claimed") list = campaigns.filter((c) => claimCount(c.key) > 0);
    else if (S.tab === "all" && query) list = campaigns;

    if (query) {
      list = list.filter((campaign) => {
        const haystack = `${campaign.name} ${campaign.owner || ""} ${(campaign.rewards || [])
          .map((reward) => reward.name)
          .join(" ")}`.toLowerCase();
        return haystack.includes(query);
      });
    }
    return list.map(campaignAsCard);
  }

  function renderFeed() {
    const grid = $("#roundGrid");
    const empty = $("#emptyState");
    const emptyText = $("#emptyText");
    const loadMore = $("#loadMoreBtn");
    const loadMoreCount = $("#loadMoreCount");
    const note = $("#feedNote");
    if (!grid || !S.data) return;

    const all = filteredRounds();
    const campaignCards = feedCampaigns();
    const visible = [...campaignCards, ...all.slice(0, S.limit)];

    if (note) {
      const roundCount = pluralize(S.data.rounds ? S.data.rounds.length : 0, "ивент", "ивента", "ивентов");
      if (S.tab === "claimed") note.textContent = "Ивенты, где ты уже отметил награды";
      else if (S.tab === "live") note.textContent = "Что идёт прямо сейчас: раунды и кампании Twitch Drops";
      else if (S.tab === "upcoming") note.textContent = "Анонсированные раунды и кампании Twitch Drops";
      else if (S.tab === "ended") note.textContent = `Завершённые раунды Twitch Drops · ${roundCount}`;
      else note.textContent = `Все официальные раунды Twitch Drops · ${roundCount}`;
    }

    grid.innerHTML = visible
      .map((item) => cardTemplate(item, item.kind === "campaign" ? "campaign" : "round"))
      .join("");

    const isEmpty = all.length === 0 && campaignCards.length === 0;
    if (empty) empty.hidden = !isEmpty;
    if (isEmpty && emptyText) {
      if (S.query) emptyText.textContent = `По запросу «${S.query}» ничего не нашлось.`;
      else if (S.tab === "live")
        emptyText.textContent = STATIC_MODE
          ? "Сейчас ничего не идёт. Загляни позже — новые ивенты появятся в следующем снимке."
          : "Сейчас ничего не идёт. Загляни позже — лента обновляется автоматически.";
      else if (S.tab === "upcoming") emptyText.textContent = "Новые ивенты пока не анонсированы.";
      else if (S.tab === "ended") emptyText.textContent = "Завершённых ивентов пока нет.";
      else if (S.tab === "claimed")
        emptyText.textContent = "Отмечай награды как «Забрано», и ивенты появятся здесь.";
      else emptyText.textContent = "Попробуй изменить фильтр или поисковый запрос.";
    }

    if (loadMore) {
      const rest = all.length - S.limit;
      loadMore.hidden = rest <= 0;
      if (rest > 0 && loadMoreCount) {
        loadMoreCount.textContent = `+${Math.min(PAGE_SIZE, rest)}`;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Статус в шапке                                                     */
  /* ------------------------------------------------------------------ */

  function setTopStatus(mode, text) {
    const dot = $("#statusDot");
    const label = $("#statusText");
    if (dot) {
      dot.className =
        "status-dot" +
        (mode === "offline" ? " is-old" : mode === "stale" ? " is-stale" : mode === "loading" ? " is-loading" : "");
    }
    if (label) label.textContent = text;
  }

  function updateTopbarStatus() {
    if (!S.data || checking) return;
    if (document.getElementById("gate")) return;
    const meta = S.data.meta || {};
    if (STATIC_MODE) {
      const builtAt = meta.lastSuccess || meta.sourceGeneratedAt || 0;
      if (builtAt) {
        const fresh = Date.now() - builtAt <= 24 * 60 * 60 * 1000;
        setTopStatus(fresh ? "online" : "stale", `Снимок от ${formatDateTime(builtAt)}`);
      } else {
        setTopStatus("stale", "Статический снимок");
      }
      return;
    }
    if (meta.lastError && !meta.lastSuccess) {
      setTopStatus("offline", "Источник недоступен · повторяем");
      return;
    }
    if (meta.lastSuccess) {
      const age = Date.now() - meta.lastSuccess;
      if (meta.lastError) {
        setTopStatus("stale", `Обновлено ${timeAgo(meta.lastSuccess)} · источник недоступен`);
      } else if (age > 6 * 3600 * 1000) {
        setTopStatus("stale", `Данные устарели · ${timeAgo(meta.lastSuccess)}`);
      } else {
        setTopStatus("online", `Обновлено ${timeAgo(meta.lastSuccess)}`);
      }
      return;
    }
    if (meta.lastCheck) setTopStatus("loading", "Проверяем Twitch…");
    else setTopStatus("loading", "Ожидание данных…");
  }

  function render() {
    if (!S.data) return;
    renderHero();
    renderStats();
    renderCampaigns();
    renderFeed();
    updateTopbarStatus();
    if (S.openKey) updateModalClaimsUI();
  }

  /* ------------------------------------------------------------------ */
  /*  Модальное окно                                                     */
  /* ------------------------------------------------------------------ */

  function showModal(html) {
    const modal = $("#modal");
    const content = $("#modalContent");
    if (!modal || !content) return;
    content.innerHTML = html;
    content.scrollTop = 0;
    modal.hidden = false;
    document.body.classList.add("is-locked");
    tgShowBackButton(true);
  }

  function updateBackButton() {
    const modal = $("#modal");
    tgShowBackButton(Boolean(modal && !modal.hidden));
  }

  function closeModal() {
    const modal = $("#modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove("is-locked");
    S.openKey = null;
    S.modalKind = null;
    updateBackButton();
  }

  function findEvent(key) {
    if (!S.data || !key) return null;
    const round = (S.data.rounds || []).find((r) => r.key === key);
    if (round) return { kind: "round", item: { ...round, liveStatus: roundStatus(round) } };
    const campaign = (S.data.campaigns || []).find((c) => c.key === key);
    if (campaign) return { kind: "campaign", item: { ...campaign, liveStatus: campaignStatus(campaign) } };
    return null;
  }

  function dropModalCover(item, badgeHtml, subtitle, kicker) {
    const image = safeImg(item.image);
    return `
      <div class="drop-cover">
        ${
          image
            ? `<div class="drop-cover-media"><img src="${esc(image)}" alt="" referrerpolicy="no-referrer" onerror="this.parentNode.remove()"/></div>`
            : ""
        }
        <div class="drop-cover-body">
          <div class="drop-cover-top">
            ${badgeHtml}
            <span class="drop-cover-kicker">${esc(kicker)}</span>
          </div>
          <h2 id="modalTitle">${esc(item.name)}</h2>
          ${subtitle ? `<p class="drop-cover-sub">${esc(subtitle)}</p>` : ""}
        </div>
      </div>`;
  }

  function metaChips(items) {
    const list = items.filter(Boolean);
    if (!list.length) return "";
    return `<div class="drops-meta-row">${list
      .map((item) => `<span class="drops-chip">${icon(item.icon)} ${item.html}</span>`)
      .join("")}</div>`;
  }

  function claimedSummaryHtml(key, total) {
    return `Забрано <strong>${claimCount(key)}</strong> из ${total}`;
  }

  function claimAllButtonHtml(key, total) {
    const done = total > 0 && claimCount(key) >= total;
    return `${icon(done ? "minus" : "check")} ${done ? "Снять все отметки" : "Отметить всё"}`;
  }

  function modalToolbarHtml(key, total, { funpay = false, sourceUrl, sourceLabel = "Twitch" } = {}) {
    const done = total > 0 && claimCount(key) >= total;
    return `
      <div class="drop-toolbar">
        <span class="claimed-summary">${claimedSummaryHtml(key, total)}</span>
        <button class="btn btn-ghost btn-sm" type="button" data-claim-all data-key="${esc(key)}" data-mode="${done ? "clear" : "all"}">
          ${claimAllButtonHtml(key, total)}
        </button>
        ${funpay ? `<span class="funpay-round-slot" data-funpay-round></span>` : ""}
        <a class="btn btn-ghost btn-sm" href="${esc(safeHref(sourceUrl, "https://www.twitch.tv/drops/campaigns"))}" target="_blank" rel="noreferrer">${icon("external")} ${esc(sourceLabel)}</a>
      </div>`;
  }

  function rewardKindLabel(kind) {
    if (kind === "team") return "Награда команды";
    if (kind === "streamer") return "Награда стримера";
    if (kind === "general") return "Общая награда";
    return "Награда Twitch";
  }

  function rewardTemplate(reward, key, { kind = "general" } = {}) {
    const claimed = isClaimed(key, reward.id);
    const streamers = Array.isArray(reward.streamers) ? reward.streamers : [];
    const meta = [
      reward.watchMinutes > 0
        ? `${icon("clock")} ${esc(formatMinutes(reward.watchMinutes))}`
        : `${icon("spark")} без просмотра`,
      reward.claimedCount ? `${icon("users")} ${esc(compactNumber(reward.claimedCount))}` : ""
    ]
      .filter(Boolean)
      .join('<span class="meta-sep">·</span>');

    const streamerAvatars = streamers
      .slice(0, 5)
      .map((streamer) => {
        const avatar = safeImg(streamer.avatar);
        return avatar
          ? `<img src="${esc(avatar)}" alt="${esc(streamer.name)}" title="${esc(streamer.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"/>`
          : "";
      })
      .filter(Boolean)
      .join("");

    return `
      <div class="reward${claimed ? " is-claimed" : ""}" data-reward="${esc(reward.id)}">
        <div class="reward-thumb">${
          safeImg(reward.image)
            ? `<img src="${esc(reward.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"/>`
            : icon("gift")
        }</div>
        <div class="reward-info">
          <div class="reward-kind">${esc(rewardKindLabel(kind))}</div>
          <h4 title="${esc(reward.name)}">${esc(reward.name)}</h4>
          <div class="reward-meta">${meta}</div>
          ${
            streamerAvatars
              ? `<div class="reward-streamers">${streamerAvatars}${
                  streamers.length > 5 ? `<span>+${streamers.length - 5}</span>` : ""
                }</div>`
              : ""
          }
        </div>
        <button class="claim-toggle" type="button" data-claim data-key="${esc(key)}" data-id="${esc(reward.id)}" data-claimed="${claimed ? "1" : "0"}" title="${claimed ? "Снять отметку" : "Отметить как забранное"}" aria-label="${claimed ? "Снять отметку «Забрано»" : "Отметить как забранное"}">
          ${icon(claimed ? "check" : "plus")}
        </button>
      </div>`;
  }

  function rewardsBlockHtml(key, rewards, { kind = "general" } = {}) {
    return `<div class="rewards-grid" id="rewardsGrid">
      ${rewards.map((reward) => rewardTemplate(reward, key, { kind: reward.kind || kind })).join("")}
    </div>`;
  }

  function renderRoundModalSkeleton(round) {
    const info = [
      { icon: "calendar", html: esc(formatRange(round.startsAt, round.endsAt)) },
      round.skinsCount
        ? { icon: "gift", html: esc(pluralize(round.skinsCount, "скин", "скина", "скинов")) }
        : null
    ];
    const html = `
      ${dropModalCover(
        round,
        statusBadge(round.liveStatus),
        round.subtitle,
        `Раунд #${round.number} · Twitch Drops`
      )}
      <div class="modal-body drop-modal-body">
        ${metaChips(info)}
        <div class="drop-modal-state" data-drop-state>
          <span class="spinner" aria-hidden="true"></span> Загружаем список наград…
        </div>
      </div>`;
    showModal(html);
  }

  function renderRoundModalHtml(round, detail) {
    const key = round.key;
    const rewards = (detail && detail.rewards) || [];
    const total = rewards.length || round.skinsCount || 0;
    const status = roundStatus(round);
    const countdownTs = status === "upcoming" ? round.startsAt : round.endsAt;
    const info = [
      { icon: "calendar", html: esc(formatRange(round.startsAt, round.endsAt)) },
      countdownTs && status !== "ended"
        ? {
            icon: "clock",
            html: `${status === "upcoming" ? "старт через" : "до конца"} <strong data-countdown="${esc(countdownTs)}">${esc(timeLeft(countdownTs - Date.now()))}</strong>`
          }
        : null,
      total ? { icon: "gift", html: esc(pluralize(total, "награда", "награды", "наград")) } : null,
      detail && detail.participants
        ? { icon: "users", html: `${esc(compactNumber(detail.participants))} участников` }
        : null
    ];

    return `
      ${dropModalCover(
        round,
        statusBadge(status),
        round.subtitle || (detail && detail.subtitle) || "",
        `Раунд #${round.number} · Twitch Drops`
      )}
      <div class="modal-body drop-modal-body">
        ${metaChips(info)}
        ${
          rewards.length
            ? `${modalToolbarHtml(key, total, {
                funpay: true,
                sourceUrl: round.sourceUrl || (detail && detail.sourceUrl) || "https://twitch.facepunch.com/",
                sourceLabel: "Twitch"
              })}
              ${rewardsBlockHtml(key, rewards)}`
            : `<div class="drop-modal-state">Для этого раунда пока нет списка наград. Обычно он появляется к началу ивента.</div>`
        }
      </div>`;
  }

  function renderCampaignModalHtml(campaign) {
    const key = campaign.key;
    const rewards = campaign.rewards || [];
    const total = rewards.length;
    const status = campaignStatus(campaign);
    const info = [
      { icon: "calendar", html: esc(formatRange(campaign.startsAt, campaign.endsAt)) },
      campaign.endsAt && status !== "ended"
        ? {
            icon: "clock",
            html: `${status === "upcoming" ? "старт через" : "до конца"} <strong data-countdown="${esc(campaign.endsAt)}">${esc(timeLeft(campaign.endsAt - Date.now()))}</strong>`
          }
        : null,
      total ? { icon: "gift", html: esc(pluralize(total, "награда", "награды", "наград")) } : null,
      campaign.owner ? { icon: "trophy", html: esc(campaign.owner) } : null
    ];

    return `
      ${dropModalCover(
        campaign,
        statusBadge(status),
        campaign.description,
        `Кампания · ${campaign.owner || "Twitch"}`
      )}
      <div class="modal-body drop-modal-body">
        ${metaChips(info)}
        ${
          rewards.length
            ? `${modalToolbarHtml(key, total, {
                funpay: false,
                sourceUrl: campaign.detailsUrl || "https://www.twitch.tv/drops/campaigns",
                sourceLabel: "Twitch"
              })}
              ${rewardsBlockHtml(key, rewards, { kind: "general" })}`
            : `<div class="drop-modal-state">Twitch ещё не показал список наград этой кампании.</div>`
        }
      </div>`;
  }

  function openDropModal(key) {
    const found = findEvent(key);
    if (!found) return;
    S.openKey = key;
    S.modalKind = found.kind;
    haptic("light");

    if (found.kind === "campaign") {
      showModal(renderCampaignModalHtml(found.item));
      return;
    }

    const cached = S.details.get(key);
    if (cached) {
      showModal(renderRoundModalHtml(found.item, cached));
      ensureFunpayPrices(key, found.item.number);
      return;
    }
    renderRoundModalSkeleton(found.item);
    void loadRoundDetails(found.item);
  }

  async function loadRoundDetails(round) {
    try {
      const resp = await authFetch(
        `/api/drops/round/${encodeURIComponent(round.platform)}/${encodeURIComponent(round.number)}`
      );
      if (handleAuthFailure(resp)) return;
      if (!resp.ok || !resp.data || !resp.data.ok || !resp.data.detail) {
        throw new Error((resp.data && resp.data.message) || "Нет данных");
      }
      S.details.set(round.key, resp.data.detail);
      if (S.openKey === round.key) {
        const content = $("#modalContent");
        if (content) {
          content.innerHTML = renderRoundModalHtml(round, resp.data.detail);
          content.scrollTop = 0;
        }
        ensureFunpayPrices(round.key, round.number);
      }
    } catch (err) {
      if (S.openKey === round.key) renderModalError(err.message);
    }
  }

  function renderModalError(message) {
    const holder = $("[data-drop-state]", $("#modalContent") || document);
    if (!holder) return;
    holder.innerHTML = `Не удалось загрузить награды: ${esc(message)}.<br/>Проверь интернет и попробуй ещё раз.`;
  }

  function getRewardIds(key) {
    if (S.modalKind === "campaign") {
      const campaign = (S.data && S.data.campaigns || []).find((c) => c.key === key);
      return campaign ? (campaign.rewards || []).map((reward) => reward.id) : [];
    }
    const detail = S.details.get(key);
    return detail ? (detail.rewards || []).map((reward) => reward.id) : [];
  }

  function updateModalClaimsUI() {
    const key = S.openKey;
    const content = $("#modalContent");
    if (!key || !content) return;
    const rows = $$(".reward", content);
    for (const row of rows) {
      const id = row.dataset.reward;
      const claimed = isClaimed(key, id);
      row.classList.toggle("is-claimed", claimed);
      const button = $(".claim-toggle", row);
      if (button) {
        button.dataset.claimed = claimed ? "1" : "0";
        button.innerHTML = icon(claimed ? "check" : "plus");
        button.title = claimed ? "Снять отметку" : "Отметить как забранное";
        button.setAttribute(
          "aria-label",
          claimed ? "Снять отметку «Забрано»" : "Отметить как забранное"
        );
      }
    }
    const summary = $(".claimed-summary", content);
    if (summary) {
      const ids = getRewardIds(key);
      const total = ids.length || rows.length;
      summary.innerHTML = claimedSummaryHtml(key, total);
    }
    const allButton = $("[data-claim-all]", content);
    if (allButton) {
      const ids = getRewardIds(key);
      const total = ids.length || rows.length;
      const done = total > 0 && claimCount(key) >= total;
      allButton.dataset.mode = done ? "clear" : "all";
      allButton.innerHTML = claimAllButtonHtml(key, total);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  FunPay                                                             */
  /* ------------------------------------------------------------------ */

  function safeFunpayOfferUrl(url) {
    return /^https:\/\/funpay\.com\/lots\/offer\?id=\d+$/.test(url || "")
      ? url
      : FUNPAY_SECTION_URL;
  }

  function funpayRoundHtml() {
    const state = S.funpay;
    if (!state || state.key !== S.openKey) return "";
    if (state.status === "idle" || state.status === "loading") {
      return `<span class="btn btn-ghost btn-sm funpay-round-btn is-loading"><i class="funpay-spinner" aria-hidden="true"></i>FunPay…</span>`;
    }
    if (state.status !== "ready") return "";
    const round = state.round;
    if (!round || !round.found) return "";
    return `<a class="btn btn-ghost btn-sm funpay-round-btn" href="${esc(
      safeFunpayOfferUrl(round.url)
    )}" target="_blank" rel="noreferrer" title="Самый дешёвый лот на FunPay за весь раунд: ${esc(
      round.title || ""
    )}">FunPay <strong>от ${esc(formatRub(round.price))}</strong>${icon("external")}</a>`;
  }

  function applyFunpayChips(key) {
    if (S.openKey !== key) return;
    const content = $("#modalContent");
    if (!content) return;
    $$("[data-funpay-round]", content).forEach((slot) => {
      slot.innerHTML = funpayRoundHtml();
    });
  }

  function ensureFunpayPrices(key, roundNumber = 0) {
    const number = Number(roundNumber) || 0;
    if (!number) return;
    const state = S.funpay;
    if (state.key === key && state.status === "loading") {
      applyFunpayChips(key);
      return;
    }
    if (state.key === key && state.status === "ready" && Date.now() - state.at < FUNPAY_TTL) {
      applyFunpayChips(key);
      return;
    }
    S.funpay = { key, status: "loading", round: null, at: 0 };
    applyFunpayChips(key);

    authFetch("/api/drops/funpay", { method: "POST", body: { roundNumber: number } })
      .then((resp) => {
        if (S.funpay.key !== key) return;
        if (!resp.ok || !resp.data || !resp.data.ok) {
          S.funpay = { key, status: "error", round: null, at: Date.now() };
          applyFunpayChips(key);
          return;
        }
        S.funpay = { key, status: "ready", round: resp.data.round || null, at: Date.now() };
        applyFunpayChips(key);
      })
      .catch(() => {
        if (S.funpay.key !== key) return;
        S.funpay = { key, status: "error", round: null, at: Date.now() };
        applyFunpayChips(key);
      });
  }

  /* ------------------------------------------------------------------ */
  /*  Отметки «Забрано»: оптимистично + откат при ошибке                 */
  /* ------------------------------------------------------------------ */

  function beginClaim(key) {
    pendingKeys.set(key, (pendingKeys.get(key) || 0) + 1);
    pendingClaims += 1;
  }

  function endClaim(key) {
    const left = (pendingKeys.get(key) || 0) - 1;
    if (left > 0) pendingKeys.set(key, left);
    else pendingKeys.delete(key);
    pendingClaims = Math.max(0, pendingClaims - 1);
    return left <= 0;
  }

  function rerenderForClaims(key) {
    render();
    if (S.openKey === key) updateModalClaimsUI();
  }

  async function onClaim(button) {
    if (!button || !S.data) return;
    const key = button.dataset.key;
    const id = button.dataset.id;
    if (!key || !id) return;
    const next = button.dataset.claimed !== "1";

    applyLocalClaim(key, id, next);
    haptic(next ? "success" : "light");
    beginClaim(key);
    rerenderForClaims(key);

    try {
      const resp = await authFetch("/api/drops/claims", {
        method: "POST",
        body: { key, itemId: id, claimed: next }
      });
      if (handleAuthFailure(resp)) {
        endClaim(key);
        return;
      }
      if (!resp.ok || !resp.data || !resp.data.ok) {
        throw new Error((resp.data && resp.data.message) || "Не удалось сохранить отметку");
      }
      const settled = endClaim(key);
      if (settled) syncClaimsFromServer(key, resp.data.claimed);
      rerenderForClaims(key);
    } catch (err) {
      endClaim(key);
      applyLocalClaim(key, id, !next);
      rerenderForClaims(key);
      toast("Не удалось сохранить отметку — попробуй ещё раз");
    }
  }

  async function onClaimAll(button) {
    if (!button || !S.data) return;
    const key = button.dataset.key;
    const clear = button.dataset.mode === "clear";
    const ids = getRewardIds(key);
    if (!key || !ids.length) return;
    const next = !clear;
    // Снимок нужен для честного отката: при ошибке возвращаем каждой награде
    // её прежнее состояние, а не просто инвертируем всё (часть могла быть уже забрана).
    const previous = new Map(ids.map((id) => [id, isClaimed(key, id)]));

    applyLocalClaims(key, ids, next);
    haptic("success");
    beginClaim(key);
    rerenderForClaims(key);

    try {
      const resp = await authFetch("/api/drops/claims-many", {
        method: "POST",
        body: { key, itemIds: ids, claimed: next }
      });
      if (handleAuthFailure(resp)) {
        endClaim(key);
        return;
      }
      if (!resp.ok || !resp.data || !resp.data.ok) {
        throw new Error((resp.data && resp.data.message) || "Не удалось сохранить отметки");
      }
      const settled = endClaim(key);
      if (settled) syncClaimsFromServer(key, resp.data.claimed);
      rerenderForClaims(key);
    } catch (err) {
      endClaim(key);
      for (const id of ids) applyLocalClaim(key, id, Boolean(previous.get(id)));
      rerenderForClaims(key);
      toast("Не удалось сохранить отметки — попробуй ещё раз");
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Информация о дропсах                                               */
  /* ------------------------------------------------------------------ */

  function openInfo() {
    const meta = (S.data && S.data.meta) || {};
    const lastCheck = meta.lastSuccess ? formatFullDate(meta.lastSuccess) : "ещё не было";
    const nextCheck = meta.nextCheck ? formatDateTime(meta.nextCheck) : "—";
    const poll = (S.data && S.data.settings && S.data.settings.pollMinutes) || 5;
    const hapticsRow =
      inTelegram()
        ? `<label class="info-toggle">
            <input type="checkbox" id="infoHaptics" ${prefs.haptics ? "checked" : ""} />
            <span><strong>Вибрация</strong><em>Отклик при отметке наград на телефоне</em></span>
          </label>`
        : "";
    const html = `
      <div class="drop-cover drop-cover-info">
        <div class="drop-cover-body">
          <span class="status-badge is-ended">WipeTracker · Дропсы</span>
          <h2 id="modalTitle">О дропсах и данных</h2>
          <p class="drop-cover-sub">Откуда берутся раунды Twitch Drops Rust, как работают отметки «Забрано» и цены FunPay.</p>
        </div>
      </div>
      <div class="modal-body drop-modal-body">
        <div class="info-section">
          <h4>Раунды и кампании</h4>
          <p>Лента показывает официальные раунды Twitch Drops для Rust и отдельные активные кампании Twitch, которых нет среди раундов. Статусы «LIVE», «СКОРО» и «ЗАВЕРШЁН» считаются по датам старта и окончания.</p>
          <p>Во вкладках можно отфильтровать идущие сейчас, будущие и завершённые ивенты, а также те, где уже есть отметки «Забрано». Поиск ищет по названию раунда и номеру, а у кампаний — ещё и по владельцу и наградам.</p>
        </div>
        <div class="info-section">
          <h4>Награды и отметки «Забрано»</h4>
          <p>Открой карточку ивента, чтобы увидеть список наград, нужное время просмотра и стримеров. Кнопка «+» отмечает награду как забранную, «Отметить всё» — весь ивент, прогресс виден на карточке и в сводке.</p>
          <p>${
            STATIC_MODE
              ? "Это статическая версия для GitHub Pages. Отметки сохраняются только в локальном хранилище этого браузера и не синхронизируются между устройствами. Очистка данных сайта сбросит отметки."
              : "Отметки хранятся в аккаунте WipeTracker и синхронизируются между телефоном и компьютером после входа в Telegram. Прогресс на карточках и вкладка «Забрано» используют одни и те же данные."
          }</p>
        </div>
        <div class="info-section">
          <h4>Цены FunPay</h4>
          <p>В карточке раунда показывается самый дешёвый лот FunPay за весь раунд. ${
            STATIC_MODE
              ? "В статическом снимке цена зафиксирована на момент сборки сайта и может отличаться от текущей."
              : "Цены обновляются не чаще раза в 10 минут и носят справочный характер."
          } WipeTracker не продаёт дропсы — ссылка ведёт на FunPay.</p>
        </div>
        <div class="info-section">
          <h4>Источники и обновление</h4>
          <p>Раунды, кампании и детали наград — из <strong>DropsDB</strong>; если кампании Twitch недоступны, используется резервный источник <strong>SunkwiBOT/twitch-drops-api</strong>. Ссылки ведут на Twitch и twitch.facepunch.com.</p>
          <p>${
            STATIC_MODE
              ? `Это статическая сборка для GitHub Pages: раунды, награды и цены сохранены в файлах сайта. Снимок собран <strong>${esc(lastCheck)}</strong> (время твоё локальное); чтобы его обновить, пересобери и загрузи сайт заново.`
              : `Бэкенд WipeTracker проверяет источник каждые ${esc(String(poll))} ${esc(plural(poll, ["минуту", "минуты", "минут"]))}; кнопка в шапке запускает проверку вручную. Последнее успешное обновление: <strong>${esc(lastCheck)}</strong>; следующая проверка: <strong>${esc(nextCheck)}</strong>.`
          }</p>
        </div>
        ${hapticsRow}
        <div class="modal-support">
          <div>
            <strong>Остались вопросы?</strong>
            <span>Поддержка в Telegram: @eclipsee666</span>
          </div>
          <a class="btn btn-primary btn-sm" href="https://t.me/eclipsee666" target="_blank" rel="noreferrer">Написать</a>
        </div>
      </div>`;
    S.openKey = null;
    S.modalKind = null;
    showModal(html);
  }

  /* ------------------------------------------------------------------ */
  /*  Авторизация через Telegram и загрузка данных с бэкенда             */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /*  Статический режим (GitHub Pages)                                   */
  /*  Снимок drops-data.js + отметки в localStorage этого браузера.       */
  /* ------------------------------------------------------------------ */

  function cloneStatic(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function normalizeStaticClaims(raw) {
    const clean = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
    for (const [key, map] of Object.entries(raw)) {
      if (!/^(round|campaign):[A-Za-z0-9:_-]{1,140}$/.test(key)) continue;
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;
      const items = {};
      for (const [id, at] of Object.entries(map)) {
        const cleanId = String(id || "").trim();
        if (!cleanId || cleanId.length > 160) continue;
        const stamp = Number(at);
        items[cleanId] = Number.isFinite(stamp) && stamp > 0 ? stamp : Date.now();
      }
      if (Object.keys(items).length) clean[key] = items;
    }
    return clean;
  }

  function loadStaticClaims() {
    try {
      return normalizeStaticClaims(JSON.parse(localStorage.getItem(STATIC_CLAIMS_KEY) || "{}"));
    } catch (err) {
      return {};
    }
  }

  function persistStaticClaims() {
    try {
      const clean = normalizeStaticClaims((S.data && S.data.claimed) || {});
      localStorage.setItem(STATIC_CLAIMS_KEY, JSON.stringify(clean));
      staticClaims = clean;
      return true;
    } catch (err) {
      return false;
    }
  }

  function buildStaticState() {
    const snap = staticSnapshot || {};
    const rounds = cloneStatic(snap.rounds || []);
    const campaigns = cloneStatic(snap.campaigns || []);
    const claimed = cloneStatic(staticClaims);
    const builtAt = Number(snap.generatedAt) || Date.now();
    const claimedTotal = Object.values(claimed).reduce(
      (sum, map) => sum + (map && typeof map === "object" ? Object.keys(map).length : 0),
      0
    );
    return {
      app: { name: "WipeTracker Drops", version: "static", static: true },
      settings: { pollMinutes: 0 },
      meta: {
        ...(snap.meta || {}),
        lastSuccess: builtAt,
        lastCheck: builtAt,
        sourceGeneratedAt: snap.sourceGeneratedAt || builtAt,
        nextCheck: 0,
        lastError: null,
        firstRunDone: true
      },
      rounds,
      campaigns,
      claimed,
      stats: {
        liveRounds: rounds.filter((r) => r.status === "live").length,
        liveCampaigns: campaigns.filter((c) => c.status === "live").length,
        upcoming: rounds.filter((r) => r.status === "upcoming").length + campaigns.filter((c) => c.status === "upcoming").length,
        totalRounds: rounds.length,
        claimedTotal
      }
    };
  }

  function findStaticEvent(key) {
    if (!S.data || !key) return null;
    return [...(S.data.rounds || []), ...(S.data.campaigns || [])].find((event) => event.key === key) || null;
  }

  async function staticFetch(path, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const route = String(path || "").split("?")[0];
    let body = null;
    if (options.body) {
      if (typeof options.body === "string") {
        try {
          body = JSON.parse(options.body);
        } catch (err) {
          body = null;
        }
      } else if (typeof options.body === "object") {
        body = options.body;
      }
    }
    const answer = (status, data) => ({ status, ok: status >= 200 && status < 300, data });

    if (route === "/api/drops" && method === "GET") {
      return answer(200, { ok: true, state: S.data });
    }
    if (route === "/api/drops/check" && method === "POST") {
      return answer(200, { ok: true, state: S.data });
    }
    if (route === "/api/drops/funpay" && method === "POST") {
      const number = Number(body && body.roundNumber) || 0;
      const table = (staticSnapshot && staticSnapshot.funpay) || {};
      const round = table[String(number)] || table[number] || { found: false };
      return answer(200, {
        ok: true,
        updatedAt: (staticSnapshot && staticSnapshot.funpayUpdatedAt) || (staticSnapshot && staticSnapshot.generatedAt) || Date.now(),
        stale: true,
        items: [],
        round: cloneStatic(round)
      });
    }
    const roundMatch = route.match(/^\/api\/drops\/round\/([a-z0-9_-]+)\/(\d+)$/i);
    if (roundMatch && method === "GET") {
      const platform = roundMatch[1].toLowerCase();
      const number = Number(roundMatch[2]);
      const round = ((S.data && S.data.rounds) || []).find((item) => item.platform === platform && item.number === number);
      if (!round) return answer(404, { ok: false, error: "round_not_found", message: "Раунд не найден" });
      const detail = staticSnapshot && staticSnapshot.details && staticSnapshot.details[round.key];
      if (!detail) return answer(502, { ok: false, error: "source_unavailable", message: "В статическом снимке нет деталей этого раунда" });
      return answer(200, {
        ok: true,
        round,
        detail: cloneStatic(detail),
        claimed: cloneStatic((S.data.claimed && S.data.claimed[round.key]) || {})
      });
    }
    if ((route === "/api/drops/claims" || route === "/api/drops/claims-many") && method === "POST") {
      const key = String((body && body.key) || "");
      if (!findStaticEvent(key)) return answer(404, { ok: false, error: "event_not_found", message: "Ивент не найден" });
      const rawIds = route.endsWith("many") ? (body && body.itemIds) : [body && body.itemId];
      const ids = Array.isArray(rawIds)
        ? Array.from(new Set(rawIds.map((id) => String(id == null ? "" : id).trim()).filter((id) => id && id.length <= 160)))
        : [];
      if (!ids.length) return answer(400, { ok: false, error: "bad_request", message: "Не переданы награды" });
      // Оптимистичные изменения уже лежат в S.data.claimed (applyLocalClaim / applyLocalClaims).
      if (!persistStaticClaims()) {
        return answer(500, { ok: false, error: "storage_error", message: "Не удалось сохранить отметки в браузере" });
      }
      return answer(200, { ok: true, key, claimed: cloneStatic((S.data.claimed && S.data.claimed[key]) || {}) });
    }
    return answer(404, { ok: false, error: "not_found" });
  }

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

  async function initStaticMode() {
    try {
      await loadStaticScript(`drops-data.js?v=${encodeURIComponent(STATIC_BUILD)}`);
    } catch (err) {
      renderGate("network");
      return;
    }
    const snap = window.WIPETRACKER_DROPS_SNAPSHOT;
    if (!snap || !Array.isArray(snap.rounds) || !Array.isArray(snap.campaigns)) {
      renderGate("network");
      return;
    }
    staticSnapshot = snap;
    staticClaims = loadStaticClaims();
    S.data = buildStaticState();
    S.statusSig = statusSignature();
    const refreshBtn = $("#dropsRefreshBtn");
    if (refreshBtn) {
      refreshBtn.title = "О статическом снимке";
      refreshBtn.setAttribute("aria-label", "О статическом снимке");
    }
    restoreFromGate();
    setupApp();
    render();
  }

  function apiUrl(path) {
    return API_BASE + path;
  }

  async function apiFetch(path, options = {}) {
    const res = await fetch(apiUrl(path), options);
    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      data = null;
    }
    return { status: res.status, ok: res.ok, data };
  }

  function authFetch(path, options = {}) {
    if (STATIC_MODE) return staticFetch(path, options);
    const opts = { ...options };
    opts.headers = { ...(options.headers || {}), Authorization: `Bearer ${authToken}` };
    if (opts.body && typeof opts.body !== "string") {
      opts.body = JSON.stringify(opts.body);
      if (!opts.headers["Content-Type"]) opts.headers["Content-Type"] = "application/json";
    }
    return apiFetch(path, opts);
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

  function failAccess(reason, access) {
    closeModal();
    renderGate(reason, access);
  }

  function handleAuthFailure(resp) {
    if (!resp) return false;
    if (resp.status === 401) {
      failAccess("auth_failed");
      return true;
    }
    if (resp.status === 403) {
      failAccess("subscription", (resp.data && resp.data.access) || authAccess || {});
      return true;
    }
    return false;
  }

  function restoreFromGate() {
    const gate = document.getElementById("gate");
    if (gate) gate.remove();
    hiddenByGate.forEach(({ el, hidden }) => {
      el.hidden = hidden;
    });
    hiddenByGate = [];
  }

  function renderGate(reason, access) {
    const page = $(".page");
    if (!page) return;
    const existing = document.getElementById("gate");
    if (existing) existing.remove();
    else {
      hiddenByGate = Array.from(page.children).map((el) => ({ el, hidden: el.hidden }));
      hiddenByGate.forEach(({ el }) => {
        el.hidden = true;
      });
    }

    let title = "";
    let text = "";
    let actions = "";
    let statusText = "";
    let statusMode = "stale";

    if (reason === "no_telegram") {
      title = "Открой WipeTracker в Telegram";
      text =
        "Трекер работает как Mini App внутри Telegram, а данные дропсов доступны только подписчикам. Открой бота @WipeTracker_bot и нажми кнопку «Открыть WipeTracker».";
      actions = `<a class="btn btn-primary" href="https://t.me/WipeTracker_bot" target="_blank" rel="noreferrer">Открыть бота @WipeTracker_bot</a>`;
      statusText = "Откройте в Telegram";
    } else if (reason === "subscription") {
      const expired = access && access.expiredAt;
      title = "Нужна подписка";
      text =
        (expired ? `Подписка закончилась ${formatFullDate(expired)}. ` : "") +
        "Доступ к дропсам — по подписке: 150 ⭐ за 30 дней. Оформи или продли её в боте @WipeTracker_bot, затем нажми «Проверить доступ».";
      actions = `<a class="btn btn-primary" href="https://t.me/WipeTracker_bot" target="_blank" rel="noreferrer">Оформить в @WipeTracker_bot</a><button class="btn btn-ghost" type="button" data-gate-retry>Проверить доступ</button>`;
      statusText = "Нужна подписка";
      statusMode = "offline";
    } else if (reason === "telegram_failed") {
      title = "Не удалось подключиться к Telegram";
      text = "Переоткрой Mini App. Если не помогает — проверь интернет и нажми «Повторить».";
      actions = `<button class="btn btn-primary" type="button" data-gate-retry>Повторить</button>`;
      statusText = "Нет связи с Telegram";
    } else if (reason === "expired" || reason === "auth_failed") {
      title = "Сессия устарела";
      text = "Переоткрой Mini App из Telegram или нажми «Повторить».";
      actions = `<button class="btn btn-primary" type="button" data-gate-retry>Повторить</button>`;
      statusText = "Сессия устарела";
    } else {
      title = "Нет связи с сервером";
      text = "Не удалось связаться с сервером трекера. Проверь интернет и попробуй ещё раз.";
      actions = `<button class="btn btn-primary" type="button" data-gate-retry>Повторить</button>`;
      statusText = "Нет связи с сервером";
    }

    setTopStatus(statusMode, statusText);

    const gate = document.createElement("section");
    gate.className = "gate";
    gate.id = "gate";
    gate.innerHTML = `<span class="eyebrow"><b>WipeTracker</b> Доступ к дропсам</span>
      <h1>${esc(title)}</h1>
      <p>${esc(text)}</p>
      <div class="gate-actions">${actions}</div>
      <p class="gate-note">Поддержка: @eclipsee666 · Доступ по подписке 150 ⭐ / 30 дней</p>`;
    page.insertBefore(gate, page.firstChild);
  }

  async function startAuthFlow() {
    if (STATIC_MODE) {
      await initStaticMode();
      return;
    }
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
      await loadStateAfterAuth();
    } finally {
      authInFlight = false;
    }
  }

  let pollTimer = null;

  async function loadStateAfterAuth() {
    let resp;
    try {
      resp = await authFetch("/api/drops");
    } catch (err) {
      renderGate("network");
      return;
    }
    if (resp.status === 401) {
      failAccess("auth_failed");
      return;
    }
    if (resp.status === 403) {
      failAccess("subscription", (resp.data && resp.data.access) || authAccess || {});
      return;
    }
    if (!resp.ok || !resp.data || !resp.data.ok || !resp.data.state) {
      renderGate("network");
      return;
    }
    S.data = resp.data.state;
    S.statusSig = statusSignature();
    restoreFromGate();
    setupApp();
    render();
  }

  function setupApp() {
    if (appStarted) return;
    appStarted = true;
    S.ready = true;
    S.statusSig = statusSignature();
    render();
    tick();
    setInterval(tick, 1000);
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void refreshState();
      }, STATE_POLL_MS);
    }
  }

  async function refreshState() {
    if (STATIC_MODE) return;
    if (!S.ready || !authToken || checking) return;
    if (pendingClaims > 0) return;
    if (document.visibilityState === "hidden") return;
    if (document.getElementById("gate")) return;
    try {
      const resp = await authFetch("/api/drops");
      if (resp.status === 401) {
        failAccess("auth_failed");
        return;
      }
      if (resp.status === 403) {
        failAccess("subscription", (resp.data && resp.data.access) || authAccess || {});
        return;
      }
      if (!resp.ok || !resp.data || !resp.data.ok || !resp.data.state) return;
      applyFreshState(resp.data.state);
    } catch (err) {
      /* тихо: следующая попытка через минуту */
    }
  }

  function applyFreshState(state) {
    if (!state || pendingClaims > 0 || checking) return;
    S.data = state;
    render();
    if (S.openKey) updateModalClaimsUI();
  }

  async function forceCheck() {
    if (STATIC_MODE) {
      toast("Это статический снимок — дропсы обновляются при пересборке сайта");
      return;
    }
    if (!authToken || checking) return;
    checking = true;
    const button = $("#dropsRefreshBtn");
    if (button) {
      button.classList.add("is-spinning");
      button.disabled = true;
    }
    setTopStatus("loading", "Проверяем Twitch…");
    let ok = false;
    try {
      const resp = await authFetch("/api/drops/check", { method: "POST" });
      if (handleAuthFailure(resp)) return;
      if (!resp.ok || !resp.data || !resp.data.ok || !resp.data.state) {
        throw new Error("check_failed");
      }
      S.data = resp.data.state;
      render();
      if (S.openKey) updateModalClaimsUI();
      ok = true;
    } catch (err) {
      /* покажем тост ниже */
    } finally {
      checking = false;
      if (button) {
        button.classList.remove("is-spinning");
        button.disabled = false;
      }
      updateTopbarStatus();
    }
    if (document.getElementById("gate")) return;
    toast(ok ? "Дропсы обновлены" : "Не удалось проверить дропсы — попробуй ещё раз");
  }

  /* ------------------------------------------------------------------ */
  /*  Тикер времени                                                      */
  /* ------------------------------------------------------------------ */

  function statusSignature() {
    if (!S.data) return "";
    const rounds = (S.data.rounds || []).map((r) => `${r.key}:${roundStatus(r)}`).join("|");
    const campaigns = (S.data.campaigns || []).map((c) => `${c.key}:${campaignStatus(c)}`).join("|");
    return `${rounds}#${campaigns}`;
  }

  function tick() {
    const now = Date.now();
    for (const el of $$("[data-countdown]")) {
      const target = Number(el.dataset.countdown);
      if (!target) {
        el.textContent = "—";
        continue;
      }
      const diff = target - now;
      if (diff <= 0) {
        el.textContent = el.id === "nextCheckValue" ? "сейчас" : "меньше минуты";
      } else {
        el.textContent = timeLeft(diff);
      }
    }
    const marker = $(".tab-dot");
    if (marker && S.data) {
      const live =
        (S.data.rounds || []).some((round) => roundStatus(round) === "live") ||
        (S.data.campaigns || []).some((campaign) => campaignStatus(campaign) === "live");
      marker.style.opacity = live ? "1" : "0.35";
    }
    if (!checking) updateTopbarStatus();
    if (S.ready && S.data) {
      const sig = statusSignature();
      if (sig !== S.statusSig) {
        S.statusSig = sig;
        render();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /*  События                                                            */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    $("#dropsRefreshBtn")?.addEventListener("click", () => {
      if (checking) return;
      void forceCheck();
    });

    $("#infoBtn")?.addEventListener("click", openInfo);
    $("#modalClose")?.addEventListener("click", closeModal);

    $("#tabs")?.addEventListener("click", (event) => {
      const tab = event.target.closest("[data-tab]");
      if (!tab) return;
      const next = tab.dataset.tab;
      if (!["all", "live", "upcoming", "ended", "claimed"].includes(next)) return;
      S.tab = next;
      S.limit = PAGE_SIZE;
      $$(".drops-tab", $("#tabs")).forEach((element) => {
        const active = element === tab;
        element.classList.toggle("is-active", active);
        element.setAttribute("aria-selected", active ? "true" : "false");
      });
      haptic("light");
      renderFeed();
      const feed = $("#dropsFeed");
      if (feed) {
        const top = feed.getBoundingClientRect().top + window.scrollY - 74;
        if (window.scrollY > top || window.scrollY < top - 280) {
          window.scrollTo({ top, behavior: "smooth" });
        }
      }
    });

    $("#searchInput")?.addEventListener("input", (event) => {
      S.query = event.target.value;
      S.limit = PAGE_SIZE;
      renderFeed();
    });

    $("#loadMoreBtn")?.addEventListener("click", () => {
      S.limit += PAGE_SIZE;
      renderFeed();
    });

    document.addEventListener("change", (event) => {
      if (event.target && event.target.id === "infoHaptics") {
        savePrefs({ haptics: Boolean(event.target.checked) });
        if (event.target.checked) haptic("light");
      }
    });

    document.addEventListener("click", (event) => {
      const claim = event.target.closest("[data-claim]");
      if (claim) {
        event.preventDefault();
        void onClaim(claim);
        return;
      }
      const claimAll = event.target.closest("[data-claim-all]");
      if (claimAll) {
        event.preventDefault();
        void onClaimAll(claimAll);
        return;
      }
      const checkNow = event.target.closest("[data-check-now]");
      if (checkNow) {
        event.preventDefault();
        if (!checking) void forceCheck();
        return;
      }
      const retry = event.target.closest("[data-gate-retry]");
      if (retry) {
        event.preventDefault();
        void startAuthFlow();
        return;
      }
      if (event.target.closest("[data-close-modal]")) {
        closeModal();
        return;
      }
      const opener = event.target.closest("[data-open]");
      if (opener) {
        event.preventDefault();
        openDropModal(opener.dataset.open);
        return;
      }
      if (inTelegram()) {
        const link = event.target.closest("a[href]");
        const href = link ? link.getAttribute("href") || "" : "";
        if (/^https?:\/\//i.test(href)) {
          event.preventDefault();
          openExternal(href);
        }
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeModal();
        return;
      }
      if (
        (event.key === "Enter" || event.key === " ") &&
        event.target.matches('[data-open][role="button"], .campaign-card[role="button"]')
      ) {
        event.preventDefault();
        openDropModal(event.target.dataset.open);
      }
    });

    window.addEventListener("focus", () => {
      void refreshState();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void refreshState();
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Старт                                                              */
  /* ------------------------------------------------------------------ */

  function init() {
    initTheme();
    initTelegramIntegration();
    bindEvents();
    void startAuthFlow();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
