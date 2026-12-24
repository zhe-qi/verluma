# Verluma

[Architecture](https://zheqi.mom/docs/architecture) · [AI development guide](docs/ai-workflow.md) · [Live demo](https://demo.zheqi.mom) · [Quick start](#quick-start) · [简体中文](./README.md)

Verluma is an enterprise TypeScript full-stack starter built around an **AI harness**. Source-aware tooling, architectural checks and cross-module regression tests help control architectural drift during AI-assisted development.

<!-- module:ai -->

Applications can expose existing functions to an AI assistant for natural-language queries and user-confirmed actions under existing authentication, data access and audit policies.

<!-- endmodule -->

## Application architecture

The React console and Fastify backend support business systems, consumer app backends and public APIs.

React 19 · Fastify 5 · Effect 4 · PostgreSQL 18 · oRPC · Drizzle · Cedar · Hatchet

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma project banner" />
</p>

| Contract | Access                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------- |
| `admin`  | The included React console calls authenticated oRPC procedures.                                    |
| `client` | Connect a customer-facing web or mobile app via oRPC or Bearer-authenticated REST.                 |
| `public` | Expose public data via oRPC and REST. Read-only public GET procedures can also serve as MCP tools. |

### Admin console and optional modules

| Area                    | Built-in features                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity and access     | Better Auth handles sign-in, sessions and passkeys. Assign roles to users. Cedar authorizes actions. Data scopes limit which records you can read or change. |
| Administration          | Dashboard, system settings, data dictionaries, announcements, a personal inbox and audit logs.                                                               |
| Files and notifications | Direct browser uploads to private S3 storage, short-lived download links and server-sent events.                                                             |

<!-- template:start -->

Optional modules cover departments, approvals, imports and exports, Typst PDF printing, operations, an AI assistant and external assistant access. Projects start in single-tenant mode. See the [multi-tenancy guide](https://zheqi.mom/docs/multi-tenant) for tenant isolation.

<!-- template:end -->

<!-- module:ai -->

## AI in business applications

Business domains define tools and skills. Skills describe procedures. The server uses the caller's permissions and data scope to determine available tools and visible records.

The assistant can read filters and selections on the Users page. To disable an account with the standard write tool, the [user domain](apps/api/src/features/users/ai.ts) prepares a preview. After confirmation, the server rechecks access and account state, applies the change idempotently and links it to the audit log.

[Business skills, tool registration and audit history](https://zheqi.mom/docs/ai-assistant)

<!-- endmodule -->

## AI-assisted development and verification

Consider adding a two-factor authentication filter to a user list. The page might show only members of the current department while the total counts everyone. That discrepancy reveals information about accounts outside the viewer's scope.

The [user repository](apps/api/src/features/users/repo.ts) combines filters and data scope in `usersListWhere(input, scope)`. Both the row query and any separate count query reuse the resulting `whereClause`.

After installing dependencies, inspect the context available to an agent and the verification plan for this file.

```bash
pnpm context users --json
pnpm verify apps/api/src/features/users/repo.ts --explain --json
```

| Stage                     | Repository support                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Locate the implementation | [context](scripts/dev/context.ts) links the [page](apps/admin/src/features/system/users), [contract](libs/contract/src/domains/users), permissions, tests and [agent skills](.agents/skills). The local TypeScript MCP server supports reference searches and rename previews. |
| Enforce dependencies      | [no-sql-in-service](scripts/oxlint-verluma-plugin.mjs) flags direct Drizzle imports in `service.ts`. Services orchestrate the operation. Queries belong in `repo.ts`.                                                                                                          |
| Select regression tests   | [verify](scripts/dev/verify.ts) selects user tests and, when departments are installed, additional checks for permissions, concurrent updates and query costs.                                                                                                                 |
| Evaluate behavior         | `pnpm agent:eval --task filter` lists acceptance criteria for three filter states, pagination reset and consistent scope across rows and counts.                                                                                                                               |

`--explain` only plans checks. After editing, run `pnpm verify --changed --json` to inspect results, failures, skipped tests and rerun commands. New behavior still needs explicit assertions.

## Preventing architectural drift

Verluma organizes code by business domain. Within each domain, it separates pure logic, service orchestration and data access.

- **Dependency direction.** Alongside the service-layer SQL rule, `no-io-in-logic` restricts imports of Effect, database schemas and Node built-ins in pure logic. [Admin import rules](.oxlintrc.json) restrict dependencies on the server runtime and database packages.
- **Contract consistency.** Zod schemas supply both oRPC types and OpenAPI definitions. TypeScript identifies incompatible callers after a contract change.
- **Module composition.** Generated registries connect optional modules to the core. `pnpm gen:check` detects stale output. Template tests generate temporary projects to check module combinations.

<!-- template:start -->

The [agent evaluation tool](scripts/dev/agent-eval.ts) compares first-attempt success without intervention, attempt counts and missed requirements across models or skills. It summarizes supplied execution records without calling a model.

Derived projects record their baseline and module selection in `verluma.lock`. Teams can [review and adopt individual upstream fixes](#adopt-individual-upstream-fixes) as their code evolves.

<!-- template:end -->

## Quick start

Use Node.js `>=26` and pnpm `12.30.1`. Run the commands below from the repository root. Choose the lightweight setup for a first look, or use Docker for separate API and worker processes or database concurrency tests.

<!-- module:printing -->

With printing installed, run `pnpm build:printing` after installing dependencies to prepare the pinned Typst CLI and Chinese font. In Data Dictionaries, select a dictionary and choose **Preview PDF** to download or print all its entries. Printing works independently of imports and exports. See the [printing examples](apps/api/src/features/printing/examples/README.md) (Chinese).

<!-- endmodule -->

<!-- module:exports -->

If your project includes imports and exports, install Go 1.27.5 and Rust 1.92.0. Run `rustup target add wasm32-unknown-unknown --toolchain 1.92.0`, then run `pnpm build:transfers` after installing dependencies and whenever the file engines change. Keep `VERLUMA_TRANSFER_BUDGET` identical on the API and workers. See `.env.example` for a local profile. New file jobs require a configured budget. Verify [capacity and recovery](docs/testing.md) on your deployment hardware before release.
<!-- endmodule -->

### Try it without Docker

```bash
pnpm install --frozen-lockfile
pnpm dev:lite
```

You can skip creating an `.env` file. Open the [admin console](http://localhost:5173), choose `admin` under 快速填入测试账号 (test accounts), and click 登录 (sign in). Once the dashboard appears, try filtering the user list. Sign out and choose `member` to see what a regular user can access.

The lightweight setup stores data in PGlite, caches it in memory, and saves uploads to local disk. It runs migrations automatically and seeds an empty database with demo data. Your data survives restarts. **To erase the local database and uploads**, run `pnpm dev:lite --reset`. The default data directory is `.cache/dev-lite/`.

Hatchet Embedded runs jobs with an in-process worker. The first launch downloads and verifies the engine and its own PostgreSQL runtime. Run `pnpm hatchet:assets` ahead of time and use `VERLUMA_HATCHET_OFFLINE=1 pnpm dev:lite` to disable downloads. Use a trusted development network. See the [workflow guide](scripts/deploy/workflow/README.md).

### Full local stack (Docker)

Start Docker first. If you already have an `.env` file, check that it points to a development database where you can safely load demo data.

```bash
pnpm install --frozen-lockfile
pnpm run setup --workflows
pnpm dev:all
```

Setup creates `.env` if missing, starts PostgreSQL 18, VersityGW, Hatchet Lite, and Valkey, then runs migrations and loads demo data. By default, the API process also runs the worker. Sign in to the [admin console](http://localhost:5173). Look for “API 文档” in the startup log to find the API reference URL.

<details>
<summary>Startup diagnostics, database checks and storage settings</summary>

If startup fails, run `pnpm run doctor` to pinpoint configuration or connection problems. For a database health check, run `pnpm run doctor --db --json`. It uses the application role from `DATABASE_URL` to run nine [Splinter](docs/third-party-notices.md#supabase-splinter) checks in a read-only transaction. These cover primary keys, indexes, row-level security policies, function search paths, upgrade compatibility, and autovacuum.

Logs go to stderr. In the JSON on stdout, `ok` reports overall success. Review `findings` even when `ok` is `true`. A value of `null` for `findings` means diagnostics did not finish. A query failure or timeout (10 seconds) results in a nonzero exit code.

Omit `--workflows` to use Embedded. For a new development database, set `STATE_PROVIDER=postgres` to skip Valkey. Existing local Silo installations retain their own volume. Never mount that volume in VersityGW. If Silo occupies port 9000, set `VGW_DEV_PORT=19000` and `S3_ENDPOINT=http://localhost:19000` for the new gateway.

</details>

### Production and offline deployment

Production defaults to PostgreSQL 18, Redis or Valkey, external S3, and Hatchet Lite. To use PostgreSQL for shared state and keep objects on local disk, initialize a configuration directory outside the repository.

```bash
pnpm deployment init ../erp-config --state postgres --storage versitygw
pnpm deployment plan ../erp-config
```

Choose `--state redis|postgres` and `--storage external|versitygw` independently. Better Auth stores sessions and device bindings in the primary PostgreSQL `session` table. Authentication rate limits use the selected shared state provider. Add `--split` for separate workers or `--cluster` for an existing Hatchet installation. Use `pack`, `load`, and `init --offline` for isolated networks. Follow the [deployment guide](scripts/deploy/README.md) to provision images, TLS, secrets, model settings and snapshots before installation. Rehearse upgrades on a copy. Switching state providers requires a fresh login and reconciliation of quotas and rate limits.

<details>
<summary>Development console shortcuts, background sessions and tracing</summary>

### Development console

For day-to-day development, run `pnpm dev` in an interactive terminal. It starts the API and workspace clients under `apps/*` with a `dev` script in parallel. The admin proxy waits for this session’s API to be ready before forwarding requests. In a non-interactive terminal, `pnpm dev` starts only the API. Use `pnpm dev:all` to start the clients too.

- `pnpm setup` tries to install a platform binary. Retry with `pnpm dev install`. Installation checks SHA-256 and protocol compatibility. For offline installs, set `VERLUMA_DEV_CONSOLE_OFFLINE=1` and place the executable and its matching `.sha256` in `dist/dev-console/0.1.0/<platform>-<arch>/`. Before the first release, run `cargo build --manifest-path tools/dev-console/Cargo.toml --locked --release` in the source repository. Normal startup stays offline and falls back to plain logs.
- Press `h` for HTTP or `e` for errors and warnings. Press `/` and enter text or filters such as `service:api method:post status:5xx duration:>500` or `path:/exports db:>10`. Use ↑ ↓ and Enter to inspect a record, Tab to switch between overview, request, response and trace, `c` to copy a query, End to follow and `?` for help.
- Select a service with ← → and press `r` to restart, `x` to stop or `s` to start. `R` restarts all. Press `i` to send keys to a client and Esc to return. Native terminal shortcuts require Python 3.9+ on macOS or Linux. Other environments forward standard input. A failed service leaves the session available.
- Press `d` to detach and run `pnpm dev attach` to reconnect. Use `pnpm dev up` or `pnpm dev up lite` to start in the background. Each workspace has one session. Pressing `q` or Ctrl+C or running `pnpm dev down` stops the entire session for all connected terminals.
- Use `pnpm dev status --json` to check services and `pnpm dev restart admin` to restart the admin client. Query permitted session details with `pnpm dev inspect <requestId>` and `pnpm dev trace <traceId>`. Bodies stay in memory for up to ten minutes and may be evicted earlier. The console shows up to 500 entries. Use `pnpm logs --trace <id>` with a business or OTel trace ID for historical summaries.
- To start a single app, use `pnpm dev:api`, `pnpm dev:admin`, or `pnpm dev <app-directory>`. Set `VERLUMA_DEV_PLAIN=1` for plain text output.

</details>

<!-- template:start -->

### Create a project from the template

From the template repository root, choose a new or empty directory outside the repository.

```bash
pnpm install --frozen-lockfile
pnpm template create --out ../my-app
cd ../my-app
pnpm install --frozen-lockfile
pnpm context
```

The last command lists the features in your new project. The generator includes all modules by default. Append `--dry-run` to the `template create` command for a preview. For a minimal project, add `--without ai,external,approvals,departments,exports,imports,ops,printing`. To omit just a few modules, list only those. Imports and exports share a page, so keep or remove them together.

The generator rebuilds the registries, routes, Cedar schema, and initial migration for your selection. The directory name `my-app` does not determine the package names. To rename packages and database roles, run `pnpm rename` before initializing the database. See the [template customization guide](https://zheqi.mom/docs/create-project), then follow the quick start above.

<!-- template:end -->

## Maintaining a project created from the template

Commit the generated `verluma.lock` with your code. You can then adopt a specific upstream fix or inspect the changes to a single file before deciding what to bring over.

### Adopt individual upstream fixes

Run these commands from the Git root of your project. Replace `rename-upstream-links` in the second line with the ID of a fix marked `available` in the first command's output.

```bash
pnpm verluma updates --json
pnpm verluma patch rename-upstream-links --json
```

1. `patch` prepares and checks the patch. Review the `next` field and run the command it provides. That command checks the working tree again and preserves staged changes.
2. If edits overlap, compare the base, local, and upstream versions and resolve conflicts with your business logic in mind. Run the listed rebuilds or incremental steps. If interrupted, rerun `patch` in the same working tree.
3. Run `pnpm verluma patch <fix-id> --verify`. Once the checks pass, use `pnpm verluma patch <fix-id> --accept` to run them again and record the fix in `verluma.lock`. Run `updates` again to see what remains.

<details>
<summary>Older projects and script exit codes</summary>

If your project predates these commands, use the CLI from the [v0.1.0 release](https://github.com/zhe-qi/verluma/releases/tag/v0.1.0). From your project root, clone the release into a temporary directory. The verification scripts use dependencies installed in your project.

```bash
upstream="$(mktemp -d)/verluma"
git clone --branch v0.1.0 --single-branch https://github.com/zhe-qi/verluma.git "$upstream"
pnpm install --frozen-lockfile
node "$upstream/scripts/dev/verluma.ts" updates --upstream "$upstream" --json
```

For scripts, read `protocolVersion`, `status`, `reason`, and, where present, `id` and `next` from the JSON. Exit code `0` means the command completed, `2` means a conflict or unmet prerequisite needs attention, and `1` indicates a command or release manifest error.

</details>

### Compare one file with upstream

If you have a copy of the template in the adjacent `../verluma` directory, run these commands from your project root. For a single invocation, you can pass `--upstream <directory>` instead of setting the environment variable.

```bash
export VERLUMA_UPSTREAM=../verluma
git -C "$VERLUMA_UPSTREAM" fetch --tags origin
pnpm verluma diff apps/api/src/shared/scope-sql.ts
pnpm verluma diff apps/api/src/shared/scope-sql.ts --to origin/main
```

Only `fetch` needs a network connection. The diff shows edits made upstream, locally, or on both sides, with three-way conflict markers where edits overlap. It leaves the working tree, Git index, and lock file untouched.

- The **base version** comes from `verluma.lock`, which records the selected modules, baseline commit, tree hash, and any release tag pointing exactly at that commit. If the baseline is missing, use `--base <ref>` to specify a known fork point.
- The **target version** defaults to the highest stable version tag in the local template clone, such as `v1.2.3` or `1.2.3`. If the clone has no release tags, specify a target with `--to <ref>`.
- If a **new project already has local changes**, check `sourceDirty` to see whether the template had pending changes. The generator copies supported uncommitted source files. Both those edits and the generator's own transformations count as local differences.

## Development and deployment

- [Architecture and development guide](https://zheqi.mom/docs/architecture) · [Technical FAQ](https://zheqi.mom/docs/faq) · [Repository conventions](./AGENTS.md) · [Testing](./docs/testing.md)
- [Production deployment](https://zheqi.mom/docs/deployment) · [Database and migrations](https://zheqi.mom/docs/database) · [Files, background jobs, and notifications](https://zheqi.mom/docs/files-and-async)
- Run `pnpm check:ci` before submitting a pull request.

<!-- module:external -->

[External assistants](https://zheqi.mom/docs/ai-assistant#外部助手与管理端-mcp) are disabled by default. Pre-register clients with Better Auth, limit scopes to the required notice, dictionary or role membership queries, and check local permissions. Assistants can prefill or propose changes to an existing notice draft. Employees save and publish separately in the admin console.

<!-- endmodule -->

[Webhook integration](https://zheqi.mom/docs/webhooks) requires a signature verifier and application code to handle incoming events in addition to Hatchet.

## License

Verluma code is released under the [MIT License](./LICENSE). See the [third-party notices](./docs/third-party-notices.md) for bundled materials and asset credits.
