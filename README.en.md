# Verluma

[简体中文](./README.md) · [Documentation](https://zheqi.mom) · [Live demo](https://demo.zheqi.mom)

Verluma is a full-stack TypeScript template with a React admin console and a Fastify API. It comes with user, role, and session management, data dictionaries, announcements, and audit logs. When you want to extend a feature, you or your coding assistant can use `pnpm context` to find the relevant pages, API endpoints, and tests.

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma project banner" />
</p>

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

If startup fails, run `pnpm run doctor` to pinpoint configuration or connection problems. For a database health check, run `pnpm run doctor --db --json`. It uses the application role from `DATABASE_URL` to run nine [Splinter](docs/third-party-notices.md#supabase-splinter) checks in a read-only transaction. These cover primary keys, indexes, row-level security policies, function search paths, upgrade compatibility, and autovacuum.

Logs go to stderr. In the JSON on stdout, `ok` reports overall success. Review `findings` even when `ok` is `true`. A value of `null` for `findings` means diagnostics did not finish. A query failure or timeout (10 seconds) results in a nonzero exit code.

Omit `--workflows` to use Embedded. For a new development database, set `STATE_PROVIDER=postgres` to skip Valkey. Existing local Silo installations retain their own volume. Never mount that volume in VersityGW. If Silo occupies port 9000, set `VGW_DEV_PORT=19000` and `S3_ENDPOINT=http://localhost:19000` for the new gateway.

### Production and offline deployment

Production defaults to PostgreSQL 18, Redis or Valkey, external S3, and Hatchet Lite. To use PostgreSQL for shared state and keep objects on local disk, initialize a configuration directory outside the repository.

```bash
pnpm deployment init ../erp-config --state postgres --storage versitygw
pnpm deployment plan ../erp-config
```

Choose `--state redis|postgres` and `--storage external|versitygw` independently. Add `--split` for separate workers or `--cluster` for an existing Hatchet installation. Use `pack`, `load`, and `init --offline` for isolated networks. Follow the [deployment guide](scripts/deploy/README.md) to provision images, TLS, secrets, model settings and snapshots before installation. Rehearse upgrades on a copy. Switching state providers requires a fresh login and reconciliation of quotas and rate limits.

### Development console

For day-to-day development, run `pnpm dev` in an interactive terminal. It starts the API and workspace clients under `apps/*` with a `dev` script in parallel. The admin proxy waits for this session’s API to be ready before forwarding requests. In a non-interactive terminal, `pnpm dev` starts only the API. Use `pnpm dev:all` to start the clients too.

- `pnpm setup` tries to install a platform binary. Retry with `pnpm dev install`. Installation checks SHA-256 and protocol compatibility. For offline installs, set `VERLUMA_DEV_CONSOLE_OFFLINE=1` and place the executable and its matching `.sha256` in `dist/dev-console/0.1.0/<platform>-<arch>/`. Before the first release, run `cargo build --manifest-path tools/dev-console/Cargo.toml --locked --release` in the source repository. Normal startup stays offline and falls back to plain logs.
- Press `h` for HTTP or `e` for errors and warnings. Press `/` and enter text or filters such as `service:api method:post status:5xx duration:>500` or `path:/exports db:>10`. Use ↑ ↓ and Enter to inspect a record, Tab to switch between overview, request, response and trace, `c` to copy a query, End to follow and `?` for help.
- Select a service with ← → and press `r` to restart, `x` to stop or `s` to start. `R` restarts all. Press `i` to send keys to a client and Esc to return. Native terminal shortcuts require Python 3.9+ on macOS or Linux. Other environments forward standard input. A failed service leaves the session available.
- Press `d` to detach and run `pnpm dev attach` to reconnect. Use `pnpm dev up` or `pnpm dev up lite` to start in the background. Each workspace has one session. Pressing `q` or Ctrl+C or running `pnpm dev down` stops the entire session for all connected terminals.
- Use `pnpm dev status --json` to check services and `pnpm dev restart admin` to restart the admin client. Query permitted session details with `pnpm dev inspect <requestId>` and `pnpm dev trace <traceId>`. Bodies stay in memory for up to ten minutes and may be evicted earlier. The console shows up to 500 entries. Use `pnpm logs --trace <id>` with a business or OTel trace ID for historical summaries.
- To start a single app, use `pnpm dev:api`, `pnpm dev:admin`, or `pnpm dev <app-directory>`. Set `VERLUMA_DEV_PLAIN=1` for plain text output.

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

## Key capabilities

- **Shared contracts** use Zod to define the data for both typed oRPC calls and OpenAPI documentation. Read-only public procedures can also be exposed as MCP tools.
- **Authorization** works at two levels. Cedar checks whether a user can perform an action. The user's data scope determines which records they can list, read, or change.
- **AI assistant** tools read page filters and selections on demand and query data the user can access. After the user confirms a [proposed change](https://zheqi.mom/docs/ai-assistant), the server rechecks permissions and the target record's state before writing. It also records the operation in the audit log.
- **Backend services** are organized by feature and use Effect v4 to coordinate operations. Hatchet runs background jobs, browsers upload directly to S3 using presigned URLs, and SSE delivers notifications. Migrations and application queries use separate database roles.

## AI-assisted development

Suppose you want to add a filter to the user list. Use the first command to find the page, API, permissions, and tests. After editing the code, preview the checks and then run them.

```bash
pnpm context users --json
pnpm verify --changed --plan
pnpm verify --changed
```

If the project has no Git history yet, pass file paths directly to `pnpm verify`. The [development guide](docs/ai-workflow.md) explains how to read reports, spot missing tests, and evaluate coding assistants.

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

If your project predates these commands, use the CLI from the [v0.1.0 release](https://github.com/zhe-qi/verluma/releases/tag/v0.1.0). From your project root, clone the release into a temporary directory. The verification scripts use dependencies installed in your project.

```bash
upstream="$(mktemp -d)/verluma"
git clone --branch v0.1.0 --single-branch https://github.com/zhe-qi/verluma.git "$upstream"
pnpm install --frozen-lockfile
node "$upstream/scripts/dev/verluma.ts" updates --upstream "$upstream" --json
```

For scripts, read `protocolVersion`, `status`, `reason`, and, where present, `id` and `next` from the JSON. Exit code `0` means the command completed, `2` means a conflict or unmet prerequisite needs attention, and `1` indicates a command or release manifest error.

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

<!-- module:approvals -->

For [business approvals](apps/api/src/features/approvals/README.md), start a real Hatchet worker. Go to **Approval management → Workflow definitions**, open the workflow, and select **Publish draft**, then **Activate workflow**.

<!-- endmodule -->
<!-- module:external -->

[External assistants](https://zheqi.mom/docs/ai-assistant#外部助手与管理端-mcp) are disabled by default. Configure Keycloak delegation and local permissions before enabling them.

<!-- endmodule -->

[Webhook integration](https://zheqi.mom/docs/webhooks) requires a signature verifier and application code to handle incoming events in addition to Hatchet.

## License

Verluma code is released under the [MIT License](./LICENSE). See the [third-party notices](./docs/third-party-notices.md) for bundled materials and asset credits.
