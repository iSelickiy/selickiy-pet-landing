# Project Overview

## Назначение

`selickiy.space` — личная страница Игоря Селицкого: контакты, раскрываемая хронология опыта, pet‑проекты любой степени готовности и лаборатория из custom HTML‑артефактов. Это не коммерческий лендинг; карьерный слой присутствует, но не доминирует.

## Стек

- Node.js 22 (`.nvmrc`, `engines`, CI, Docker)
- Next.js 16.4 с App Router и Cache Components
- React 19.2, TypeScript 5.9, Tailwind CSS 4.3
- Prisma ORM 7.10 + PostgreSQL 16
- NextAuth 4 + Google OAuth
- Tiptap 3.33, Zod, sanitize-html, file-type
- Целевой BIGVPS: Docker Compose и существующий Traefik
- Старый VPS: nginx, systemd, GitHub webhook

Локальная и production Prisma‑схема едины и используют PostgreSQL. Prisma Client генерируется в `src/generated/prisma`.

## Архитектура данных

- Публичные данные читаются через кешируемые функции из `src/lib/publicData.ts`.
- Мутации админки инвалидируют связанные cache tags.
- Rich HTML очищается на сервере; ссылки ограничены протоколами HTTP(S), mailto и tel.
- Изображения хранятся в `UPLOADS_DIR`, по умолчанию `runtime/uploads`, и доступны по `/uploads/<filename>`.
- Custom HTML хранится в `CUSTOM_PAGES_DIR`, по умолчанию `runtime/custom-pages`.
- Runtime‑файлы не входят в git checkout.

## Production

Текущий production на старом VPS использует checkout `/var/www/portfolio`, runtime state `/var/lib/portfolio`, app `127.0.0.1:3000`, webhook `127.0.0.1:9000` и nginx на 80/443. Его конфиги сохранены как legacy и не применяются к новому серверу.

Целевой BIGVPS использует Docker Compose в `<DEPLOY_PATH>/releases`, symlink `<DEPLOY_PATH>/current` и env `<DEPLOY_PATH>/shared/.env`. Next.js не публикует host port и доступен через Traefik по отдельному hostname. PostgreSQL, uploads и custom pages находятся в named volumes; публичного порта PostgreSQL нет.

Health: `GET /api/health`. Ответ 200 возможен только при успешном `SELECT 1` в PostgreSQL; также возвращаются `commit` и `builtAt`.

## Инфраструктурная админка

- `/admin/server` показывает память, диск и контейнеры BIGVPS, позволяет запускать, останавливать и перезапускать незащищённые контейнеры без удаления данных.
- Внутренний `bigvps-control` находится в `infra/control-plane`, на VPS развёрнут в `/opt/bigvps/apps/bigvps-control`. Он не имеет host-портов и Traefik-маршрутов, доступен только из Docker network лендинга.
- Next.js обращается к control-plane по bearer token из `CONTROL_PLANE_TOKEN`; публичные API дополнительно требуют NextAuth admin session, а мутации проверяют Origin.
- `bigvps-control`, CouchDB, app/db/migrate лендинга и Traefik защищены от действий через UI. Docker socket не подключается к контейнеру лендинга.
- Self-hosted LiveSync работает как отдельный сервис; управление vault’ами через админку лендинга отсутствует.
- Старый BIGVPS Admin остаётся отдельным fallback и этим deployment не управляется.

## Универсальный MCP OAuth прокси (раздел «MCP и OAuth»)

- `/admin/mcp` — универсальный конструктор подключений к любым внешним OAuth/MCP-серверам (одинаковая форма и движок для любого инструмента, без специальных веток под отдельные сервисы; в форме есть необязательные подсказки-шаблоны только для заполнения видимых полей). Позволяет настроить OAuth провайдера (в т.ч. авто-discovery), получить токен (стандартный вход OAuth Authorization Code + PKCE с авто-refresh или универсальная ручная вставка кода/токена), загрузить список ручек, включать/отключать их и проверять вызовом прямо из админки.
- Для внешних клиентов (ChatGPT, Claude Code, MCP Inspector) каждая интеграция публикует Streamable HTTP эндпоинт `/mcp/<slug>` под встроенным OAuth 2.1 сервером лендинга на том же домене (`issuer` автоматически из `NEXTAUTH_URL`, в production `https://selickiy.space`). Discovery: `/.well-known/oauth-authorization-server` (RFC 8414) и `/.well-known/oauth-protected-resource/...` (RFC 9728); endpoints `/oauth/authorize` (+ `/oauth/consent`), `/oauth/token`, `/oauth/register` (DCR), `/oauth/revoke`.
- OAuth клиентского подключения и токен провайдера разделены (без token passthrough): клиент получает opaque Bearer/refresh токены прокси (в БД только SHA-256 хэши), а прокси обращается к upstream со своим сохранённым токеном в настроенной схеме заголовка (`Bearer`/`OAuth`/без токена) с авто-продлением по `refresh_token`.
- Данные хранятся в 10 новых таблицах `Mcp*` в PostgreSQL (строго аддитивная миграция). Upstream токены и `client_secret` шифруются AES-256-GCM ключом, автоматически выводимым через HKDF-SHA256 из уже существующего `NEXTAUTH_SECRET` — новых переменных окружения, GitHub Secrets или ручных ключей на сервере не требуется.
- Подтверждение OAuth-клиентов требует NextAuth-сессии администратора (проверка email в `ADMIN_EMAILS` при каждом запросе, проверка `Origin`/`Sec-Fetch-Site` на мутациях). Деплой выполняется через GitHub (`push` в `main` → зелёный `CI` с интеграционными тестами на PostgreSQL 16 → `Deploy BIGVPS`). Подробный runbook: [docs/mcp-oauth-proxy.md](mcp-oauth-proxy.md).

## Deploy

Сохранённый CI выполняет generate, lint, typecheck, tests, build и audit. После успешного CI для `main` отдельный workflow собирает immutable release прямо на BIGVPS, запускает one-shot `prisma migrate deploy`, проверяет внутренний и HTTPS health и переключает `current`. При ошибке выполняется rollback предыдущего app image; volumes и миграции БД не откатываются.

На старом VPS `infra/deploy.sh` продолжает описывать legacy webhook deploy. Полный BIGVPS runbook и необходимые GitHub Secrets находятся в [Deploy runbook](deploy-runbook.md).

## Backup

Существующий `portfolio-backup.timer` относится только к старому VPS. В BIGVPS deployment постоянные внешние backups, S3 и Restic не добавляются по решению владельца.

## Связанные документы

- [Deploy runbook](deploy-runbook.md)
- [Production maintenance](production-maintenance.md)
- [MCP OAuth прокси](mcp-oauth-proxy.md)
- [Custom pages specification](superpowers/specs/2026-04-04-custom-pages.md)
