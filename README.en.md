# Verluma — A Full-Stack TypeScript Template Designed for AI-Assisted Development

English | [简体中文](./README.md)

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D26-green.svg)](https://nodejs.org)
[![typescript](https://img.shields.io/badge/typescript-7.0%2B-blue.svg)](https://www.typescriptlang.org)
[![Fastify 5](https://img.shields.io/badge/Fastify-5-202020.svg)](https://fastify.dev/)
[![Effect 4](https://img.shields.io/badge/Effect-4-6741D9.svg)](https://effect.website/)

---

Verluma pairs a Fastify API with a React admin console in a TypeScript monorepo. A shared Zod contract drives the API documentation and gives the admin console typed requests and responses.

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma — Developer Platform" />
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#why-verluma">Why Verluma</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#key-capabilities">Key Capabilities</a> ·
  <a href="#deployment">Deployment</a>
</p>

## Quick Start

### Prerequisites

- **Node.js** `>= 26.0.0`
- **pnpm** `12.26.0` (install with `npm install --global pnpm@12.26.0`)
- **Docker** (for local PostgreSQL 18, Valkey 8.1 (Redis-compatible), S3-compatible object storage, and the Hatchet Lite workflow engine)

<!-- template:start -->

### Create a project from the template

From a local clone of Verluma, generate the full project and switch to its directory.

```sh
pnpm template create --out ../my-app
cd ../my-app
```

To omit the import and export modules, use `--preset without-import-export`. Add `--dry-run` to preview the preset and output path. Choose a new or empty directory outside the template repository. To try Verluma itself, run the steps below in the clone.

<details>
<summary>Preset differences and file selection</summary>

Both presets include accounts, permissions, file uploads and downloads, auditing, and webhooks. The smaller preset removes the import and export contracts, tasks, pages, dependencies, and demo data. It retains existing database migrations and blocks new download signatures for historical exports.

The generator copies working-tree contents from the Git file list and includes new TypeScript files in source directories. Add new configuration files, migrations, and assets to Git before generating. Local environment settings, editor settings, installed dependencies, logs, and template tools stay in the source repository. When maintaining the template, run `pnpm template:check` to validate both presets. Changes to shared files for the smaller preset live in `scripts/template/without-import-export.patch`.

</details>

<!-- template:end -->

### Up and Running in 4 Steps

```bash
# 1. Install dependencies
pnpm install --frozen-lockfile

# 2. One-shot setup (.env generation -> Docker infra -> migrate & seed -> S3 bucket & CORS)
pnpm run setup --workflows

# 3. Verify environment and non-privileged DB role setup
pnpm doctor

# 4. Select the API server and admin console in the dev menu
pnpm dev
```

Once both apps are running, open the [admin console](http://localhost:5173). Choose a test account under **快速填入测试账号** on the sign-in page to fill in its credentials, then sign in. The development API starts at `APP_PORT` (default `3000`) and tries the next port if it is occupied. The admin proxy follows the selected port. The API startup banner shows the interactive API reference on its `docs` line.

`setup --workflows` enables local Hatchet. Webhooks are off by default, so scheduled reconciliation skips dispatch. Manual reconciliation and replay prompt you to configure a business processor. To receive third-party callbacks, see [Webhook integration](#webhook-integration).

<details>
<summary>Local development and schema iteration</summary>

The dev menu defaults to both apps. The project-local Vite+ CLI labels logs by app. Press `Ctrl+C` to stop the services. In a non-interactive terminal, `pnpm dev` starts the API directly.

> Using external Postgres/Redis instances? Run `pnpm run setup --no-docker` to skip local containers.

### Iterating on the local schema

After `pnpm run setup`, set `DATABASE_PUSH_URL` in the root `.env` to the owner connection for your disposable development database. Run `pnpm --filter @verluma/db db:push` as you edit the Drizzle schema. Repeated pushes create no migration files.

When the feature is ready, run `pnpm --filter @verluma/db db:generate`, review the SQL, add any data backfill, and run `pnpm --filter @verluma/db db:check-ddl`. Point `DATABASE_MIGRATE_URL` at a separate database on the previous version and run `pnpm --filter @verluma/db db:migrate` to verify the upgrade. A pushed database has no journal entry for the new migration, so replaying it there can encounter existing tables or columns.

</details>

## Why Verluma

Verluma grew out of [clhoria-template](https://github.com/zhe-qi/clhoria-template) and over a year of using it in production.

In fast-moving codebases built alongside AI coding agents, entropy tends to creep in through four failure modes: **contract drift** (backend, docs, and frontend types falling out of sync), **layer leakage** (SQL in services, cross-slice table coupling, side effects inside pure logic), **silent defects** (Effect/async misuse, non-atomic state transitions, weak tests tailored to buggy code), and **unsafe operations** (destructive DDL, missing permission checks, or CSRF exposure).

- **Contract as Single Source of Truth**: `@verluma/contract` defines domain-scoped procedures and permissions once in Zod v4. From that single source, Verluma derives oRPC RPC handlers, OpenAPI 3.1 + Scalar docs, MCP tools (`/api/mcp`), typed frontend clients, and `<Can />` UI guards.
- **Architecture checks (Harness-Engineered)**: Importing `drizzle-orm` in a `service.ts` file or importing another feature slice’s `repo.ts` triggers a lint error. CI also checks destructive DDL and Cedar policies. Property tests and incremental mutation testing cover the functional core.
- **Production-Ready Out of the Box**: Ships with 17 complete system domains (including a governed AI assistant and Rust WASM blind watermarking), dual-role PostgreSQL isolation, structured Wide Events observability with security log drain/archiving, Hatchet v1 workflows, S3 presigned uploads, real-time SSE inbox notifications, and a decoupled admin console.

## Architecture

### FCIS + Hexagonal Vertical Slices

Backend feature slices live flat under `apps/api/src/features/<slice>/`, paired with contracts in `libs/contract/src/domains/<domain>/`. `@verluma/registry-plugin` scans these directories to generate `domains.gen.ts`, `routers.gen.ts`, `tasks.gen.ts`, and `ai-capabilities.gen.ts` (`pnpm gen` / `pnpm gen:check`) with no hand-maintained barrel `index.ts` glue, while `apps/api/src/composition/layers.ts` wires services and infrastructure. When adding a slice, `pnpm slice <name> --group <g> --label "<label>" --wire` scaffolds the files and updates contracts, permissions, and generated registries.

Every backend feature slice is split into four files with strict dependency boundaries enforced mechanically by `oxlint`:

| File                     | Architectural Role           | Allowed Dependencies                                                  | Mechanically Forbidden                                  |
| :----------------------- | :--------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------ |
| `logic.ts`               | Functional Core              | `@verluma/contract`, `ts-pattern`, pure helpers & types               | `effect`, `#infra/*`, `@verluma/db*`, `node:*`          |
| `service.ts`             | Imperative Shell (Effect v4) | `effect`, `#shared/*`, `#infra/*.layer`, `logic.ts`, `repo.ts`        | `drizzle-orm`, `@verluma/db/schema`, raw SQL assembly   |
| `repo.ts`                | Driven Adapter               | `drizzle-orm`, `@verluma/db/schema`, `#shared/scope-sql`, `DbService` | Cross-slice `repo.ts` imports, non-DB side-effect ports |
| `router.ts` / `tasks.ts` | Driving Adapter              | `@orpc/*`, `@verluma/contract`, local `service.ts`                    | Direct `repo.ts` SQL access, domain rule orchestration  |

## Key Capabilities

### 1. Contract-First Protocols & Scoped Security Boundaries

- **Multi-Protocol Derivation**: Contracts are organized into extensible domain scopes (shipping with `admin`, `client`, and `public` out of the box) with independent protocol exposure rules—by default, `admin` mounts exclusively at `/api/rpc/admin/*` (never exported to public REST), `client` and `public` expose both `/api/rpc/*` and OpenAPI 3.1 REST `/api/v1/*`, and procedures marked `mcp: true` are automatically exposed as MCP tools at `/api/mcp`.
- **Isolated AuthN & CSRF Protection**: Powered by Better Auth (`scrypt` + `bearer` + `username` + `twoFactor` TOTP 2FA + Passkeys + DBSC device-bound sessions + Drizzle `relations-v2` with `joins: true` single-SQL session lookups). Browser Cookie scopes enforce `Origin` / `Sec-Fetch-Site` and GET CSRF protection, while non-browser Bearer REST scopes strip `Cookie` headers before session resolution.
- **AWS Cedar Authorization & Row-Level Data Scope**: `ACTIONS` serves as the single permission truth across backend `authorize()` and frontend `<Can permission="..." />`. Ships single-tenant by default with 5-level department-tree row visibility (`ALL` / `DEPT_AND_CHILDREN` / `DEPT_ONLY` / `CUSTOM` / `SELF_ONLY`), plus opt-in PostgreSQL multi-tenant RLS primitives (`tenantColumns` / `withTenant` / `CurrentTenant` and isolation tests).

### 2. PostgreSQL 18 Foundation & Migration Guardrails

- **Modern PG 18 Primitives**: Native `DEFAULT uuidv7()` primary keys, `pgInstant` mapping to native `Temporal.Instant`, and conditional atomic SQL (`UPDATE ... WHERE id = $1 AND status = $2 RETURNING *`) for state transitions to eliminate read-then-write races.
- **Dual-Role Isolation**: Migrations run under the owner account (`DATABASE_MIGRATE_URL`), while the API runtime connects as `verluma_app` (`NOSUPERUSER`, `NOBYPASSRLS`, no DDL privileges).
- **Database migrations**: Personal development databases support Drizzle `push`. Shared environments apply Drizzle-generated SQL checked by Squawk (`db:check-ddl`), using Drizzle's official migrator wrapped with a session advisory lock and lock/statement timeouts. `@verluma/db-comments` syncs PostgreSQL comments incrementally.

### 3. 17 Built-in System Domains (End-to-End)

The system slices cover account security, organizational permissions, data governance, governed AI assistance, blind watermarking, notifications, and operations.

<details>
<summary>View the module list</summary>

| Module          | Description                                                                                                                                     |
| :-------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth`          | Session snapshot (`auth.me`), profile & presigned avatar upload, audited password changes, TOTP 2FA, Passkeys, and DBSC bound sessions          |
| `users`         | Full user lifecycle (status/soft-delete/batch ops), password reset, department binding, roles, and data scoping                                 |
| `roles`         | Role definitions, permission sets, 5-level data scopes, built-in role guards, and role-side member management                                   |
| `departments`   | Hierarchical org tree, `ancestors` path maintenance, department leaders, and child/member deletion guards                                       |
| `dicts`         | Dictionary types & items with public vs. admin visibility separation                                                                            |
| `params`        | System parameters demonstrating both Offset and Cursor (`(sortByVal, id)`) pagination                                                           |
| `resources`     | Private S3 / MinIO presigned direct uploads, `confirmUpload`, and presigned downloads                                                           |
| `exports`       | Asynchronous CSV / XLSX export jobs via Hatchet v1 with progress tracking, completion notifications, and signed download                        |
| `imports`       | Asynchronous batch import jobs via Hatchet v1 with template downloads, presigned uploads, and error reports                                     |
| `notices`       | System announcements (`draft`/`published`/`revoked` atomic transitions), rich-text editor, pinning, targeted scopes, & read counts              |
| `notifications` | Unified user inbox (personal notifications + visible notices), unread counters, mark-read, and real-time SSE push                               |
| `sessions`      | Active session inspection and forced revocation (`session:revoke`)                                                                              |
| `audit-logs`    | Structured admin audit logs (before/after snapshots + `traceId`) and login logs, with real-time 5W log drain & `.jsonl.gz` archiving            |
| `dashboard`     | Live data-driven overview aggregation (`7d/30d/90d` trends, KPI deltas, module rankings, health radar, activity)                                |
| `ops`           | Operations console: runtime/health probes, Redis `SCAN` cache governance & authz purge, Webhook inspection/replay                               |
| `ai`            | Governed admin AI assistant: streaming chat, page-context reads, approval-gated write proposals, policy-gated replay, audit & `ai:eval`         |
| `watermarks`    | Server-side blind watermark issuance, tamper reporting, & screenshot tracing backed by Rust [`watermark-wasm`](./libs/watermark-wasm/README.md) |

</details>

### 4. Admin Console (`apps/admin`)

- **Modern Frontend Stack**: React 19 (React Compiler enabled globally) + Vite 8 + TanStack Router / Query / Table / Form + Tailwind CSS v4 + Base UI (`@base-ui/react`) + Recharts + Paraglide i18n + OKLCH light/dark and frosted-glass semantic tokens.
- **Zero `sys_menu` Coupling**: Routes and navigation are statically typed in the frontend and bound directly to `Permission` from `@verluma/contract/permissions`, with declarative `<Can />` UI guards.
- **Cohesive UX & Error Mapping**: Reusable `ListPageShell`, `DetailDrawerShell`, and `DashboardShell` with multi-style tab navigation (`TabBar`), global command palette & hotkeys, rich-text notices, live SSE notification bell, AI assistant drawer & AI audit replay; `applyServerError()` maps backend `400/422` validation issues directly onto `TanStack Form` fields with one-click `traceId` copy in toasts; backed by Vitest Browser Mode visual regression and Playwright smoke E2E tests.

<p align="center">
  <img src="./docs/assets/admin-dashboard.png" alt="Verluma Admin Console — Dashboard" width="49%" />
  <img src="./docs/assets/admin-users.png" alt="Verluma Admin Console — User Management" width="49%" />
</p>

### 5. Anti-Black-Box Observability & Runtime Resilience

- **Single Wide-Event Outlet & Dedicated Security Logs**: Fastify's default request logger is disabled in favor of Effect's `WideEventCollector`, emitting one structured, credential-redacted wide event per request/job. In development, events render as colorized terminal summaries plus `.logs/dev.ndjson` (with automatic `suspected N+1` and slow-transaction warnings); in production, standard OTLP integrates cleanly (including `ai.generate` → `ai.step` → `ai.tool` tracing and a local Aspire Dashboard). Administrative audit and login logs are stored separately with post-commit real-time drain (`LogDrainService`) and `.jsonl.gz` object-storage archiving (`LogArchiveService`).
- **Production Runtime Primitives**: Zero-dependency `/healthz` and drain-aware `/readyz` (`503` on shutdown), topology-reverse graceful shutdown via Effect `bootstrap(Layer)`, HMAC-verified Webhook ingestion with `SKIP LOCKED` fallback, SSE real-time notifications, and Cap.js PoW captcha support.

## Scripts Reference

<details>
<summary>View commands by task</summary>

| Category           | Command                                                | Purpose                                                                            |
| :----------------- | :----------------------------------------------------- | :--------------------------------------------------------------------------------- |
| **Development**    | `pnpm run setup` / `pnpm doctor`                       | Bootstrap local stack / check environment & non-privileged DB roles                |
|                    | `pnpm dev`                                             | Choose the API, admin console, or both                                             |
|                    | `pnpm dev:api` / `pnpm dev:admin`                      | Start just the API or admin console                                                |
|                    | `pnpm dev:all`                                         | Start both apps directly                                                           |
|                    | `pnpm --filter @verluma/api dev:worker`                | Run standalone Hatchet background worker                                           |
| **Quality Gates**  | `pnpm gen` / `pnpm gen:check`                          | Generate or verify contract, router, task, and AI capability registries            |
|                    | `pnpm check`                                           | Run `gen:check` + `typecheck` + `lint` + `format:check` + `test` + `knip`          |
|                    | `pnpm check:ci`                                        | Local CI-equivalent gate (`db:check-ddl`, `authz:validate`, and `template:check`)  |
|                    | `pnpm mutation` / `pnpm mutation:all`                  | Incremental mutation testing against `HEAD` / full mutation run                    |
|                    | `pnpm --filter @verluma/admin test:browser`            | Run Vitest Browser Mode component and visual regression tests                      |
|                    | `pnpm --filter @verluma/admin test:e2e`                | Run Playwright smoke E2E tests                                                     |
| **AI & Scaffolds** | `pnpm slice <name> --group <g> --label "<lbl>" --wire` | Scaffold a pure FCIS vertical slice and wire it up (`--dry-run` supported)         |
|                    | `pnpm ai:eval --dry-run`                               | Run live-model AI assistant evals & baseline regression (`--baseline` / `--judge`) |
|                    | `pnpm logs -- --warnings`                              | Query `.logs/dev.ndjson` wide events (`--trace`, `--errors`, `--job`)              |
|                    | `pnpm codemod -- --pattern ...`                        | Safe `ast-grep` AST search/rewrite (preview by default, `--apply` to write)        |
|                    | `pnpm mcp:ts`                                          | Run the local TypeScript 7 symbol MCP server                                       |
| **Rebranding**     | `pnpm rename <name>`                                   | One-shot template de-branding (`--dry-run` supported)                              |

</details>

## Deployment

Generate an independent random `BETTER_AUTH_SECRET` of at least 32 characters for production. Run `pnpm run setup` only against development or test databases because it writes demo data.

- **API / Worker Image ([Dockerfile](./Dockerfile))**: Built with `vp pack` into standalone `dist/{server,worker,migrate}.js` entrypoints for independent scaling:
  - Pre-deploy migrations: `node apps/api/dist/migrate.js` (never auto-migrated on server boot)
  - API server: `APP_ROLE=api node apps/api/dist/server.js` (or `APP_ROLE=all` for single-process deployment)
  - Background worker: `docker build --target worker -t verluma-worker .` builds the dedicated worker image. The HTTP health check applies to the API image.
- **Admin Image ([apps/admin/Dockerfile](./apps/admin/Dockerfile))**: Nginx-hosted static SPA supporting `--build-arg VITE_API_BASE_URL=...` or same-origin `/api/*` reverse proxying.

### Webhook integration

1. Implement an idempotent `WebhookEventProcessor`. Pass the same processor to `acquireCoreAppRuntime(env, { health, webhookProcessor })` in the [API entry point](./apps/api/src/composition/server.ts) and the [worker entry point](./apps/api/src/worker.ts).
2. With the built-in HMAC adapter, set `WEBHOOK_PROVIDER_NAME` (default `generic`) and a dedicated `WEBHOOK_HMAC_SECRET` in both processes. When the secret is set, startup checks that a processor is installed. Run a real Hatchet worker with `APP_ROLE=all` or deploy the API and worker separately.
3. Send `POST /webhooks/<provider>` to the API. For the built-in adapter, include an event ID in the JSON body (for example, `{"id":"evt-001"}`) and send the Unix timestamp in seconds as `x-webhook-timestamp` (five-minute tolerance). Set `x-webhook-signature` to the hexadecimal HMAC-SHA256 digest of the timestamp, a newline, and the raw request body. For a provider with its own verification protocol, implement a [`WebhookProviderAdapter`](./apps/api/src/infra/webhook-adapters.ts).
4. A valid request returns `204` to acknowledge receipt. Look up the event by ID on the admin console's Webhook page to verify processing.

## FAQ

> The answers below reflect strong personal opinions and engineering trade-offs drawn from real production experience, not the one true answer. Feel free to disagree or swap pieces out for your own use case.

<details>
<summary>Expand full Q&A (21 questions: language & architecture choices, framework trade-offs, AI guardrails & positioning)</summary>

### Why Fastify instead of Hono, Elysia, or NestJS?

- **Why not Hono**: My previous template, [clhoria-template](https://github.com/zhe-qi/clhoria-template), used Hono. At the time I kept the door open for running on Bun, Deno, or edge runtimes; after a full cycle in production, I no longer care about cross-runtime portability—committing straight to the Node.js ecosystem is far more pragmatic and has a higher ceiling. On the framework itself, Hono still had friction around full Zod contract integration and server-side ergonomics, and its production plugin ecosystem is nowhere near Fastify's.
- **Why not Elysia**: Elysia is tightly geared toward Bun. Once I decided not to bet on Bun and to go all-in on Node.js, Elysia was off the table.
- **Why not NestJS**: For a large project built by a 10+ engineer team, NestJS is indeed a safe, opinionated default. Verluma, however, targets **small-to-medium teams (fewer than 10 backend engineers)**—and honestly, far fewer day-to-day projects truly qualify as "large" than people assume. At that scale, NestJS's decorators, module boilerplate, and IoC container feel overly heavy, adding an extra abstraction layer with extra performance overhead, and in practice AI doesn't write NestJS nearly as well as expected. More importantly, NestJS mainly shines when a team lacks architectural guardrails; Verluma already enforces a cohesive architecture through FCIS + hexagonal boundaries and mechanical lint gates, so stacking a heavy framework on top isn't necessary.

Once you commit to Node.js, Fastify 5's encapsulated plugin scopes (isolating `health`, `auth`, `rpc`, and `webhook`), mature security baseline, and throughput are simply a better fit.

### Why TypeScript Instead of Another Backend Language?

- **Unified full stack and maximum AI leverage**: TypeScript unifies the frontend and backend language and type system, letting contracts and data models be reused directly and sharply reducing the context-switching cost of full-stack work. More importantly, in the age of AI-assisted coding, TypeScript not only has the largest ecosystem and training corpus, but its strong static type system also acts as a built-in error guardrail, catching the vast majority of structural mistakes in AI-generated code at compile time.
- **Taking the "single-threaded" critique in stride**: Most business systems are bottlenecked by I/O-bound work (database queries, cache reads/writes, network requests), not pure CPU computation. Node.js's event-loop-based, non-blocking async I/O model handles high-concurrency I/O with ease; in production, multi-process or multi-instance containers readily saturate multi-core CPUs, while native Worker Threads isolate routine background computation.
- **A smooth performance escape hatch (Rust + napi-rs / WASM)**: Choosing TypeScript does not mean giving up low-level performance. When a genuinely CPU-heavy hot spot appears (complex file parsing, encryption, image processing, and so on), there is no need to rewrite the whole backend stack for a local bottleneck — with mature napi-rs or WebAssembly, AI can cheaply write standalone Rust modules to take over the core computation (as demonstrated by the bundled Rust [`watermark-wasm`](./libs/watermark-wasm/README.md) module), keeping TypeScript's high development velocity while approaching native execution limits.

### Why a Modular Monolith Instead of Microservices?

A monolith is not the sin. Premature microservices are.

- **Lower cognitive overhead for development and operations**: Until team size and business boundaries actually demand independent delivery from multiple teams, a monolith skips distributed transactions, cross-service tracing, and complex deployment orchestration. Local debugging, repo-wide refactors, and incident triage are far faster. Strict module boundaries keep the code clean without splitting services.
- **Microservices solve an organizational problem, not a silver bullet**: Splitting too early usually lands you in a "distributed monolith" — all the complexity of a distributed system with none of the independent-evolution payoff.
- **A smooth scaling path**: Keep the application layer stateless, scale horizontally across instances, and add caching, message queues, and read replicas; that covers the vast majority of high-concurrency workloads. If one module ever needs extreme resources or independent scaling, peel it off along the existing clear boundaries — far cheaper than going all-in on microservices from day one.

### Why PostgreSQL 18, and Why We Hold Off on Sharding?

- **Feature-complete, fewer moving parts**: PostgreSQL has a mature query optimizer, rigorous SQL standard support, and rich native and extension capabilities such as JSONB, arrays, full-text search, and even pgvector. In many cases you can avoid bolting on MongoDB or Elasticsearch, which meaningfully reduces architectural complexity. PostgreSQL 18 adds asynchronous I/O (AIO), native UUIDv7, and index skip scan, making single-node performance very strong on modern hardware.
- **No dogmatic early sharding**: Many teams introduce sharding early out of habit from an era of weaker hardware. Shard too soon and you immediately give up cross-table JOINs, foreign-key constraints, and local ACID transactions, while development and operations costs multiply. In reality, database bottlenecks depend on hot-data volume and read/write concurrency, not raw row counts. On modern NVMe SSDs and large memory, a well-modeled and well-indexed single PostgreSQL node can comfortably handle tens of millions to hundreds of millions of rows.
- **A gradual capacity path**: When a single table truly reaches the billion-row scale (especially time-series workloads such as logs and orders), reach first for PostgreSQL's native declarative partitioning, which addresses index bloat, declining hot-data cache hit rates, VACUUM maintenance cost, and cold-data archiving. Only when business growth pushes single-node physical I/O or write throughput to its real ceiling should you move to read replicas, vertical database splitting, or a distributed cluster — the pragmatic engineering choice.

### Can You Run on PostgreSQL Alone?

For small teams, splitting PostgreSQL, Redis, object storage, and a workflow engine into four separately operated components adds real operational and billing overhead. Verluma agrees with the direction of “collapsing onto PostgreSQL where possible”, but the current boundary needs to be stated plainly: the default runtime is still PostgreSQL + Redis + S3-compatible storage + Hatchet + OTLP, and there is no out-of-the-box “PG-only” preset yet.

- **Already inside PostgreSQL**: sessions, auditing, idempotency, business data, and Hatchet task state all live in PostgreSQL (Hatchet Lite reuses the same instance with a separate database). In development, `HATCHET_PROVIDER=stub` skips the workflow container, but the stub only records dispatches and does not execute tasks; production still requires `real`.
- **Not yet collapsed**: Redis handles authorization caching, version `INCR`, cross-instance SSE Pub/Sub, and distributed locks; object storage uses the S3 protocol; observability requires an OTLP endpoint. All three are bound to production implementations by the composition root today; the in-memory/`layerStub` variants serve tests only.
- **The switchable boundary is already in place**: `RedisService`, `StorageService`, and `HatchetService` are isolated as Effect services under `apps/api/src/infra/`, and business slices depend only on the interfaces. To actually build a “PG-only lite” profile, you can add PG table caching, `LISTEN/NOTIFY`, advisory locks, large objects/local disk, and `SKIP LOCKED` or pgmq for queues, then switch the composition root through a lightweight preset without touching business code.

In other words: PG-only is a **low-cost evolution direction** in the current architecture, not a shipped default. Teams optimizing for the smallest operational surface can use this to weigh cutting Redis / S3 / workflow components against what they give up.

### Why "reinvent the wheel" when Yudao, RuoYi, and Cool-Admin already exist?

I'm a pragmatist too—if an existing open-source template matched what I needed and someone else maintained it for me, I would gladly use it instead of building my own.

Verluma exists precisely because those mature frameworks don't match my current needs: most of them were shaped around manual CRUD workflows and database-driven configuration, whereas in an AI-assisted workflow I want a **single full-stack TypeScript contract source of truth, machine-enforced architectural guardrails, and a lean modern infrastructure stack**. Tools aren't universally good or bad—they're either a fit or they aren't. If existing frameworks work for you, keep using them; Verluma is for teams that share these constraints.

### Why Effect? Is the learning curve worth it?

For pure hand-written code, Effect does carry an upfront learning curve. In the **AI-assisted coding era, though, the trade-off clearly tilts in its favor**:

- **Errors and dependencies live in the type system**: `Effect<A, E, R>` makes expected domain errors (`E`) and external ports (`R`) explicit at compile time, drastically reducing the chance that an AI drops a dependency or silently swallows a failure.
- **Native hexagonal ports and testability**: `Context.Service` + `Layer` act directly as ports and adapters—real Postgres/Redis/S3 in production, `layerStub()` in tests—without bolted-on DI containers or brittle global mocks.
- **Production runtime primitives out of the box**: topology-reverse graceful shutdown (`bootstrap(Layer)`), fiber-scoped request context (`CurrentTx`, `CurrentWideEvent`), structured concurrency, and `AbortSignal` interruption come built in.

We also keep a strict **cognitive boundary**: Effect stays inside backend `service.ts` and `infra/` shells, never leaks into pure `logic.ts` functions or the React admin console, and is backed by repo-local Effect v4 rules and custom `verluma/*` lint checks to catch common AI mistakes automatically.

### Why AWS Cedar instead of Casbin?

`clhoria-template` used Casbin, and in practice I didn't see a good reason to carry it forward. Moving to AWS Cedar (written in Rust and evaluated locally in Node.js via `@cedar-policy/cedar-wasm`) comes down to two things:

- **Contract-derived schema + static validation**: `ACTIONS` in `@verluma/contract` generates `cedar.schema.json` from a single source of truth, and CI runs `cedar validate` so policy typos or permission drift are caught before release.
- **Room for fine-grained and row-level authorization**: beyond action-level RBAC, Cedar leaves a clean path for ABAC attribute checks, policy templates (ReBAC), and department-tree row-level data scoping without rewriting authorization later.

That said, you don't have to adopt everything blindly: if you only need straightforward admin RBAC, `clhoria-template`'s authorization setup already works great for that scope—you can easily have an AI adapt or port that lighter setup instead.

### What is Cap.js for? Can I use it for public C-end traffic or SMS anti-abuse?

- **What Cap.js does**: it is a lightweight, self-hosted **Proof-of-Work (PoW) captcha**. The browser solves a batch of SHA-256 challenges in WASM to obtain a one-time token, which the backend consumes atomically via Redis `GETDEL` to prevent replay. It requires no third-party account, does no user tracking, adds minimal UX friction, and raises the compute cost of credential-stuffing scripts.
- **Where to stop (important)**: **use Cap.js for low-frequency internal flows like admin sign-in only**. For public consumer-facing entry points—**especially SMS verification anti-abuse**—do not rely on PoW alone. Distributed bot farms can chew through PoW challenges cheaply and cause real financial loss; use a managed behavioral captcha and risk-control service (such as Alibaba Cloud Captcha) for those endpoints.

### Why FCIS + Hexagonal Architecture instead of DDD?

Classic heavyweight DDD—deep directory hierarchies, aggregates, value objects, and domain services—was largely designed **for humans to read and align mental models across large teams**. With AI coding agents, deep folder nesting and abstract indirection inflate context overhead and make it easier for the agent to produce boilerplate or drift across layers.

**FCIS (Functional Core, Imperative Shell) + Hexagonal Architecture** stays clear for human readers while fitting how AI writes reliable code: every slice has the same four flat files (`logic.ts`, `service.ts`, `repo.ts`, `router.ts`); the pure functional core runs millisecond unit, property, and incremental mutation tests without a database; and every dependency boundary is enforced mechanically by `oxlint` rather than relying on code review memory.

### Isn't Node.js 26 too aggressive?

**Node.js 26 is already the current LTS release.**

More broadly, I always recommend staying on the latest maintained release line rather than clinging to old majors—Node.js continues to disclose and patch high-severity security vulnerabilities, and staying behind often means running known CVEs in production. Node 26 LTS also gives you native `Temporal` and stable TypeScript type-stripping out of the box, cutting out polyfills and build glue.

### With so many templates out there, why choose Verluma?

To be upfront: I focus heavily on **AI Agent engineering**, so this template has a real technical bar and **is not aimed at complete beginners**.

It was not whipped up on a whim by prompting an AI once—it is distilled from years of full-stack engineering and real production lessons carried over from my previous template. Every dependency, architectural boundary, and safety guardrail reflects real pitfalls encountered in production. Up front it saves you weeks of scaffolding and trial-and-error; later, as the codebase grows under heavy human + AI iteration, having a reliable architecture with hard boundaries pays for itself many times over.

### Why are the dependencies so new (including beta / rc)? Is this production-ready?

First, the facts: the vast majority of Verluma's baseline (Node 26 LTS, TypeScript 7, Effect 4, Fastify 5, Zod 4, Better Auth, Cedar WASM, React 19, etc.) is **stable GA**. Only two lines—`@orpc/*` (`2.0.0-beta.x`) and `drizzle-orm` / `drizzle-kit` (`1.0.0-rc.x`)—are explicitly tracked pre-releases documented in the [version baseline](./docs/versions.md), and every active dependency is pinned to an exact version in `pnpm-workspace.yaml`'s `catalog:`.

Beta and RC releases are far past early alpha; their core APIs and runtime behavior are solid, and the repo backs them with full typechecking, unit/integration suites, and Playwright E2E checks. Conversely, assuming "older means safer" often traps teams on known bugs, security issues, and poor typing—starting on a healthy modern baseline under automated test guardrails is far less painful than a forced generational rewrite later.

### Why no `sys_menu` database-driven dynamic menus?

Database-driven dynamic menus aren't a best practice in the first place—declaring resources and routes in code like **Refine** does, then gating visibility and actions by permissions, is a much cleaner pattern.

Page components already live in frontend code. Pushing route trees into a `sys_menu` table creates code-vs-database drift, throws away route type safety, and forces manual menu SQL migrations on every release. Keeping routes in code while the database owns roles and `Permission` actions is far simpler.

### Why oRPC instead of tRPC or plain REST?

I tried tRPC before—once routers and types grow complex, IDE type inference slows to a crawl, sometimes to the point where types barely load at all.

Beyond that, tRPC only covers internal RPC, leaving OpenAPI and MCP to third-party plugins. With oRPC, a single Zod v4 contract natively derives `/api/rpc/*`, standard OpenAPI 3.1 REST `/api/v1/*`, and `/api/mcp` tools while keeping `admin`, `client`, and `public` exposure boundaries cleanly separated.

### Why Drizzle instead of Prisma?

Putting it plainly: **Prisma just doesn't feel good to use—that's it.**

Drizzle stays close to real SQL without extra black-box abstractions, making conditional atomic updates, dynamic department-scope filters, and custom `pgInstant` columns straightforward.

### Why Hatchet instead of BullMQ or Temporal?

BullMQ lives on top of Redis with weaker persistence and workflow visibility, often forcing you to build your own dashboard; Temporal is powerful, but its operational and mental overhead is too heavy for most business apps.

Hatchet stores task state directly in PostgreSQL, ships with a built-in UI, retries, and workflow orchestration, and hits the sweet spot in complexity. In local development, `HATCHET_PROVIDER=stub` lets you skip running the container altogether.

### Why Better Auth instead of hand-rolled JWT, Clerk, or Auth.js?

Authentication is a security minefield—password hashing, session fixation, CSRF, TOTP 2FA, Passkeys, and DBSC device binding are all easy to get subtly wrong when hand-rolling JWTs. Compared to hosted SaaS auth like Clerk, all data stays in your own database with no per-MAU billing or vendor lock-in. Paired with Drizzle `relations-v2` and `joins: true`, session lookups run in a single SQL query while supporting both browser Cookie scopes and pure Bearer API scopes.

### Why so many lint rules, DDL gates, and mutation tests? Doesn't it slow down feature work?

These guardrails are primarily built for **AI agents** (Harness Engineering), not to punish humans.

AI writes code fast, but it also quietly leaks layers, introduces risky DDL, or writes shallow tests that always pass. Shifting those checks into `oxlint`, Squawk, `cedar validate`, and incremental mutation testing is far more reliable than relying on manual review. For day-to-day feature work, `pnpm slice --wire` handles the scaffolding so you focus on business rules rather than boilerplate.

### Can this be used for consumer apps (mobile / mini-programs) or multi-tenant SaaS?

Yes. Contracts are split into `admin`, `client`, and `public` scopes out of the box—`client` and `public` expose standard OpenAPI 3.1 REST (`/api/v1/*`) with Bearer authentication, ready for mobile apps, mini-programs, consumer web frontends, and third-party integrations.

For multi-tenancy, the default stays clean and single-tenant instead of forcing `tenant_id` onto every table, while the repo already ships opt-in PostgreSQL RLS multi-tenant primitives (`tenantColumns`, `tenantRlsPolicy`, `DbService.withTenant`, `CurrentTenant`, and isolation tests) so you can turn on SaaS multi-tenancy without a rewrite.

### Why Base UI instead of Ant Design or Radix UI?

Ant Design is heavy and tightly coupled to its own styling system, making deep customization with AI awkward. Base UI paired with Tailwind CSS v4 and the local-source shadcn pattern keeps every component right inside the repo, highly customizable, actively maintained, and virtually black-box-free for AI edits.

---

> Most of the pitfalls you can think of in a typical production app have already been accounted for in the architecture and guardrails here—and for any edge cases I missed, issues and PRs from the community are always welcome.

</details>

## Documentation

- **Architecture & Conventions**: [AGENTS.md](./AGENTS.md) · [apps/admin/AGENTS.md](./apps/admin/AGENTS.md) · [llms.txt](./llms.txt)
- Open the Scalar API reference at the `docs` URL in the API startup banner and select **管理端（admin）** to see RPC routes, request and response schemas, and permissions. Scalar is available in non-production environments.
- **Engineering References**: [AI Workflow](./docs/ai-workflow.md) · [Testing](./docs/testing.md) · [Security Invariants](./docs/security.md) · [Version Constraints](./docs/versions.md) · [Glossary](./docs/glossary.md)

<details>
<summary>Optional external Agent Skills</summary>

Daily development relies on the bundled `.agents/skills/`; the following external skills can be added selectively when needed:

- **Pre-release repository security audit ([cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill))**: Keep daily PR reviews on the bundled `adversarial-review`. Before releases or after major changes to auth, Cedar policies, department data scopes, webhooks, or MCP/A2A endpoints, run Cloudflare's six-phase coverage-ledger and independent verifier pipeline inside an isolated sandbox, keeping generated audit artifacts out of the main branch.
- **Selective workflow helpers ([mattpocock/skills](https://github.com/mattpocock/skills))**: Avoid installing the full repo or running its `setup` script; pick individual skills in your personal global directory as needed:
  - **`grill-me` / `grill-with-docs`**: Interrogate edge cases, failure flows, and trade-offs down the design tree before starting a new domain or complex state machine.
  - **`handoff`**: Compress current state, decisions, pitfalls, and next steps into a structured handoff when spanning multiple sessions.
  - **`improve-codebase-architecture`**: Use occasionally as a read-only advisor to spot tight coupling or shallow modules while keeping refactors aligned with Verluma's FCIS boundaries and Rule of Three.

</details>

## Contributing

Pushes and pull requests run secret scanning, static checks, environment and Redis regression tests, and DDL and authorization validation. A manual CI run or a `v*` tag runs the full suite, template checks, and production image builds.

Issues and Pull Requests are welcome. Before submitting a PR, please verify the full CI-equivalent gate locally:

```bash
pnpm check:ci
```

## License

Verluma code is released under the [MIT License](./LICENSE). See the [third-party notices](./docs/third-party-notices.md) for bundled materials, upstream licenses, and AI-generated image credits.
