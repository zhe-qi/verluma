# Verluma

[简体中文](./README.md) · [Documentation](https://zheqi.mom) · [Live demo](https://demo.zheqi.mom)

Verluma is a full-stack TypeScript template for AI-assisted development, with a Fastify backend and a React admin console. Both share a Zod contract that drives typed oRPC calls, OpenAPI documentation, and MCP tools.

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma project banner" />
</p>

## Key capabilities

- **Admin and authorization.** Built-in user, role, department, dictionary, announcement, and audit modules. AWS Cedar controls action permissions, and roles and departments determine data access.
- **AI assistant.** Reads page context on demand, queries business data, and performs audited writes after user approval.
- **Backend infrastructure.** PostgreSQL 18, Hatchet background jobs, presigned S3 uploads, SSE notifications, and webhooks. Migrations and application runtime use separate database roles.
- **Engineering guardrails.** Effect v4 orchestrates business operations, and vertical slices organize the code. Type checks, lint rules, migration checks, and tests enforce key boundaries.

## Quick start

Use Node.js `>=26` and pnpm `12.26.0`.

### Zero-Docker quick start

No Docker or `.env` setup is required. From the repository root, run:

```bash
pnpm install --frozen-lockfile
pnpm dev:lite
```

`dev:lite` runs with persistent PGlite, in-memory cache/queue stubs, and local disk object storage under `.cache/dev-lite/`, automatically running migrations and seeding demo data. Open the [admin console](http://localhost:5173) and use the test account shortcut on the sign-in page. Run `pnpm dev:lite --reset` to wipe and recreate the local data.

### Full local stack (Docker)

When you need real PostgreSQL 18, Valkey, S3, and Hatchet workflows, start Docker and run:

```bash
pnpm install --frozen-lockfile
pnpm run setup --workflows
pnpm dev:all
```

Setup creates `.env`, starts local services, runs migrations, and seeds demo data. The API startup log includes the API reference URL. Run `pnpm run doctor` to diagnose setup issues.

<!-- template:start -->

### Create a project from the template

```bash
pnpm install --frozen-lockfile
pnpm template create --out ../my-app
cd ../my-app
```

Choose a new or empty directory outside the source repository. Use `--without ai`, `--without exports,imports`, `--without ops`, or `--without departments` to exclude modules. The generator builds a fresh initial migration for the selected modules. Use `--dry-run` to preview. Then follow the quick start above in the new project. [Template customization guide](https://zheqi.mom/docs/create-project)

<!-- template:end -->

### Compare one file with upstream

Commit the generated `verluma.lock` alongside your project. It records the selected modules, the template commit and its tree hash, and the release tag pointing exactly at that commit, if any. Creation includes supported uncommitted sources. The `sourceDirty` flag records whether the template checkout had pending changes. Copied edits and generator transformations count as local differences.

Run these commands from the generated project root. When its Git history is separate, point `VERLUMA_UPSTREAM` at a local template clone, or pass `--upstream <directory>` for one invocation.

```bash
export VERLUMA_UPSTREAM=../verluma
git -C "$VERLUMA_UPSTREAM" fetch --tags origin
pnpm verluma diff apps/api/src/shared/scope-sql.ts
pnpm verluma diff apps/api/src/shared/scope-sql.ts --to origin/main
```

The default target is the highest stable version tag in the template clone (`v1.2.3` or `1.2.3`). Use `--to <ref>` if there are no release tags, or `--base <ref>` to supply a known fork point if the locked baseline is unavailable. The offline diff reports upstream-only, local-only and two-sided changes, with three-way conflict markers for overlapping text. The command leaves the working tree, Git index and lock untouched.

## Development and deployment

- [Architecture and development guide](https://zheqi.mom/docs/architecture) · [Technical FAQ](https://zheqi.mom/docs/faq) · [Repository conventions](./AGENTS.md) · [Testing](./docs/testing.md)
- [Production deployment](https://zheqi.mom/docs/deployment) · [Database and migrations](https://zheqi.mom/docs/database) · [Webhook integration](https://zheqi.mom/docs/webhooks)
- Run `pnpm check:ci` before submitting a pull request.

## License

Verluma code is released under the [MIT License](./LICENSE). See the [third-party notices](./docs/third-party-notices.md) for bundled materials and asset credits.
