# Agent Notes

- Это git/deploy-клон, который пушится в GitHub.
- Source of truth по проекту: [docs/project-overview.md](docs/project-overview.md)
- Спецификация custom pages: [docs/superpowers/specs/2026-04-04-custom-pages.md](docs/superpowers/specs/2026-04-04-custom-pages.md)
- На старом VPS используются PostgreSQL, nginx, systemd и webhook deploy; целевой BIGVPS использует Docker Compose и Traefik.
- Prisma client генерируется в `src/generated/prisma`.
- Runtime HTML pages должны жить в `CUSTOM_PAGES_DIR`, а не в git.
- Локально и на сервере используется единая PostgreSQL-схема; подмены Prisma-файлов больше нет.
- Runtime uploads живут в `UPLOADS_DIR`, custom HTML — в `CUSTOM_PAGES_DIR`; оба каталога находятся вне git checkout.
- На старом VPS app и webhook слушают только `127.0.0.1`; на BIGVPS порты контейнеров не публикуются на хост.
- macOS metadata files `._*` считаются мусором и не должны попадать ни в git, ни на сервер.
- Модуль универсального MCP OAuth прокси живёт в `src/lib/mcp/`, `src/app/mcp/`, `src/app/oauth/`, `src/app/.well-known/`, `src/app/api/admin/mcp/` и `/admin/mcp` (`docs/mcp-oauth-proxy.md`). Движок полностью универсальный — без специальных веток или колонок `preset` под конкретные сервисы (`src/lib/mcp/formTemplates.ts` — только клиентская подсказка заполнения полей формы, backend его не импортирует). Шифрование токенов провайдера — только через AES-GCM хелперы `src/lib/mcp/crypto.ts` (ключ автоматически выводится HKDF из уже существующего `NEXTAUTH_SECRET`, новых env-ключей на сервере не добавлять), наши токены OAuth — только как SHA-256 хэши. Не допускать token passthrough (токен клиента никогда не уходит в upstream, токен провайдера никогда не возвращается клиенту) и не писать в логи/аудит тексты сообщений/писем, аргументы ручек и токены. Upstream `401` нельзя отдавать клиенту прокси как `401` с `WWW-Authenticate` (иначе клиент зациклит OAuth). Не ставить `Referrer-Policy: no-referrer` на странице согласия (браузер шлёт `Origin: null` и ломает CSRF-проверку). Не возвращать `export const dynamic`/`runtime` в `route.ts`/`page.tsx` при `cacheComponents: true` (использовать `connection()`/`safeConnection()` внутри `<Suspense>`). Не ломать `requireAdmin` и проверку `ADMIN_EMAILS`.
- Деплой этого проекта идёт через GitHub: коммит и push в `main` → зелёный workflow `CI` (unit + интеграционные тесты на PostgreSQL 16 + build + audit) → автоматический `Deploy BIGVPS`. Не выкладывать через прямой SSH/rsync мимо GitHub и не пушить при красных локальных проверках. Откат — тоже через workflow `Deploy BIGVPS` с полным предыдущим SHA.
- Проверки перед сдачей: `npm run verify` и `npm audit --omit=dev --audit-level=high` зелёные. Интеграционные тесты `npm run test:integration` запускаются только против локальной PostgreSQL БД, имя которой оканчивается на `_test` (`TEST_DATABASE_URL`); никогда не направлять их в production-БД и не трогать чужие локальные базы.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
