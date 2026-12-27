# WipeTracker backend

Node.js-сервер (без зависимостей): проверяет Telegram `initData`, смотрит подписку в `bot/data/subscriptions.json` (админам доступ всегда), отдаёт `server/data/servers.json` и данные Twitch-дропсов только при активном доступе. Также раздаёт статику из `public/` и сам загружает дропсы по расписанию через `server/drops.js`.

## Запуск

```bash
node server/server.js
# локально: server\start-server.cmd -> http://127.0.0.1:8787
```

Переменные окружения (все необязательные): `PORT` (8787), `HOST` (127.0.0.1), `TELEGRAM_BOT_TOKEN` (иначе `bot/.token`), `WT_SESSION_SECRET` (иначе генерируется в `server/data/session-secret`), `WT_DATA_FILE`, `WT_SUBS_FILE`, `WT_WIPE_SUBS_FILE` (по умолчанию `bot/data/wipe-subs.json`), `WT_ADMINS_FILE`, `WT_ADMIN_IDS_FILE`, `WT_PUBLIC_DIR`.

Для дропсов: `WT_DROPS_DATA_DIR` (каталог данных, по умолчанию `server/data`), `WT_DROPS_STATE_FILE` (`drops-state.json`), `WT_DROPS_CLAIMS_FILE` (`drops-claims.json`), `WT_FUNPAY_CACHE_FILE` (`funpay-cache.json`), `WT_DROPS_POLL_MINUTES` (период опроса, по умолчанию 5 минут, допустимо 1–60), `WT_DROPS_POLL_MS` (период в миллисекундах для тестов).

## API

| Метод | Путь | Описание |
|---|---|---|
| POST | `/api/auth` | `{ initData }` → `{ token, user, access }`; 401 при неверной/просроченной подписи initData |
| GET | `/api/me` | `Authorization: Bearer <token>` → `{ user, access }` |
| GET | `/api/data` | `Authorization: Bearer <token>` → JSON серверов; 403 `subscription_required`, если подписки нет и пользователь не админ |
| GET | `/api/notify` | `Bearer` → `{ servers: [id, ...] }` — серверы, по которым у пользователя включены оповещения о вайпе |
| POST | `/api/notify` | `Bearer`, `{ serverId }` → переключает оповещение о вайпе сервера, возвращает `{ subscribed, servers }`; пишет в `bot/data/wipe-subs.json` (общий файл с ботом) |
| GET | `/api/drops` | `Bearer` → `{ ok, state }`: раунды и активные кампании Twitch Drops Rust, `claimed` текущего пользователя, прогресс, статистика, `meta` обновления |
| POST | `/api/drops/check` | `Bearer` → обновляет источники сейчас (не чаще раза в 20 с) и возвращает `{ ok, state }` |
| GET | `/api/drops/round/:platform/:number` | `Bearer` → `{ ok, round, detail, claimed }`: награды раунда, время просмотра, стримеры; 404 для несуществующего раунда, 502 если источник недоступен и кэша нет |
| POST | `/api/drops/claims` | `Bearer`, `{ key, itemId, claimed }` → `{ ok, key, claimed }`, где `claimed` — обновлённая карта наград ивента |
| POST | `/api/drops/claims-many` | `Bearer`, `{ key, itemIds, claimed }` → массовая отметка для ивента |
| POST | `/api/drops/funpay` | `Bearer`, `{ roundNumber, items? }` → `{ ok, updatedAt, items, round }`; `round` — самый дешёвый лот на весь раунд (`found`, `price`, `url`, `title`) |
| GET | `/api/health` | проверка живости |

`key` для отметок: `round:twitch:<номер>` или `campaign:<id>`. Все маршруты `/api/drops*` проходят через `requireAccess`: без/с битым Bearer-токеном — 401, без активной подписки и не админ — 403 `subscription_required`. Отметки хранятся по `user.id` в `server/data/drops-claims.json`; пользователи изолированы. Записи валидируются: ключ ивента должен существовать в загруженном кэше, `itemId` не пустой.

## Доступ

- **Подписчик:** запись в `bot/data/subscriptions.json` с `expiresAt > now`.
- **Админ:** username или ID в `bot/admins.json` / `bot/data/admin-ids.json` — доступ без подписки и без оплаты.
- Файлы читаются на каждый запрос: оплата, `/grant`, `/revoke` и истечение срока применяются сразу.

## Данные дропсов

- **Источники:** DropsDB (`rounds.json?platform=twitch`, `campaigns.json?current=true`, детали `rounds/twitch/{n}.json`); для кампаний при сбое — резерв `SunkwiBOT/twitch-drops-api` (`drops.json`, фильтр Rust `gameId=263490`). FunPay — публичная страница раздела `lots/1747/`.
- **Кэш:** `drops-state.json` хранит нормализованные раунды, кампании, детали и `seen`. Пишется атомарно; при старте сервер ожидает загрузку перед ответом `/api/drops`.
- **Расписание:** первичное обновление при старте, далее каждые `WT_DROPS_POLL_MINUTES`. Детали активных раундов (до 3) прогреваются при обновлении; остальные — по открытию карточки. TTL деталей: 8 минут для live, 30 дней для завершённых.
- **Кампании:** отбрасываются неигровые (нет `facepunch_item_id` и `watch_minutes > 0`), завершённые и дубли раундов (совпадающие Facepunch item id или даты + число наград).
- **Отметки:** `drops-claims.json` — `{ version, users: { "<telegram id>": { "<event key>": { "<reward id>": <timestamp> } } } }`. Пустые записи удаляются. При ошибке сохранения клиент возвращает прежние отметки.
- **FunPay:** разбор HTML страницы раздела, кэш предложений 10 минут, cooldown 60 секунд при ошибке (120 при HTTP 429). Для раунда выбирается минимальная цена среди лотов, где номер раунда стоит рядом со словом «раунд/round». Ссылки — только `https://funpay.com/lots/offer?id=<число>`.
- **Перезапуск:** состояние и отметки сохраняются между запусками; при первом запуске без кэша сервер сам загрузит источники (нужен доступ к `dropsdb.com`, `raw.githubusercontent.com`, `funpay.com` с хостинга).

## Деплой

Нужен HTTPS-адрес, доступный из Telegram. Вариант: VPS + `node server/server.js` (слушать `HOST=0.0.0.0`) + Caddy/nginx с сертификатом. Если фронтенд остаётся на GitHub Pages, укажи в `public/config.js` адрес бэкенда (`window.WIPETRACKER_API = "https://api.example.com"`); CORS уже разрешён. Если сайт и API отдаёт этот сервер — `config.js` можно оставить пустым.

Вместе с `public/` на хостинг бэкенда должны попасть `server/server.js`, `server/drops.js`, токен бота и файлы подписок/админов (или общий диск с ботом). Каталог `server/data/` с `servers.json`, `drops-state.json`, `drops-claims.json` и `funpay-cache.json` создаётся/читается на сервере и в Git не коммитится.

В серверном режиме не забудь удалить старый `public/servers-data.js` из публичного GitHub-репозитория: API-версия фронтенда без бэкенда покажет экран «Нет связи с сервером». Для GitHub Pages без бэкенда используй статическую сборку ниже — в ней `servers-data.js` и `drops-data.js` являются штатными файлами данных.

## Статическая сборка для GitHub Pages

Если бэкенд не размещён, для публичного сайта на GitHub Pages используй `node scripts/build-pages.js`: скрипт сам обращается к `server/drops.js` (DropsDB, детали наград, FunPay), формирует `dist/pages/` с `servers-data.js`, `drops-data.js` и `config.js` (`WIPETRACKER_STATIC = true`) и не требует работы `server/server.js`. Подробности — в корневом `README.md`, раздел «Статическая версия для GitHub Pages».
