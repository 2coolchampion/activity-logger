# kolko v1

kolko is a local-first workspace for connected notes and files. Link one Entity under several parents, edit it on the Canvas and follow Backlinks in the PeekStack. The Command Palette lets you browse from Root Nodes or search titles and text.

## Quickstart

Use Node.js 26 LTS (see [`.node-version`](.node-version)) and the pnpm version pinned in `package.json`. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run dev:sandbox
```

Open [127.0.0.1:5173](http://127.0.0.1:5173). Vite proxies `/api` to the local server on port 3001. Try opening the seeded `theme.ts` from **Design Assets** or **Kolko Architecture**. Both paths lead to the same Entity. See [web shortcuts](web/README.md).

Stop the sandbox before running `pnpm run dev` for your personal workspace. Both use the same ports. Personal data lives in `./.kolko-data`, and the sandbox keeps its own `kolko.db` and `blobs/` in `./.kolko-sandbox`.

`pnpm run seed` adds demo content to an empty sandbox. It skips nonempty graphs. Set `KOLKO_DATA_DIR` to select another workspace for the server, seed and backup commands. For a one-off seed, use `pnpm run seed -- --dir <directory>`. Seeding the personal directory requires an explicit `--allow-personal`.

For a built app, stop the dev servers and run `pnpm start`. It builds the web client and serves it with the API at [127.0.0.1:3001](http://127.0.0.1:3001). The server has no authentication. Keep it local.

## Backups

Run `pnpm run backup` to snapshot the personal workspace, or pass `-- --dir <directory>` to select a source. SQLite's `VACUUM INTO` includes committed changes even while the server is running. Attachments are copied separately, so let uploads and removals finish first. Each snapshot uses a UTC folder named `YYYY-MM-DD_HH-MM-SS`.

For local backups, set `KOLKO_BACKUP_DIR` to a folder outside the workspace. For Google Drive, run these three commands and create a Drive remote named `gdrive` during configuration.

```sh
brew install rclone
rclone config
export KOLKO_BACKUP_REMOTE=gdrive:kolko-backups
```

The remote takes precedence if both destinations are set. With a destination configured, `pnpm run dev` starts a backup in the background and allows up to 15 seconds for another after graceful shutdown. Press Ctrl+C twice to exit immediately. The sandbox skips automatic backups.

## Repository layout

- [packages/core](packages/core/) defines graph types, checks containment cycles, lays out the Canvas and wraps Loro in [TextDocument](packages/core/src/text/loro-adapter.ts).
- [packages/server](packages/server/src/) serves HTTP, stores the graph and text in SQLite, indexes search with FTS5 and manages file attachments.
- [web](web/) contains the React UI, Vite configuration and Playwright tests.
- [scripts/dev.mjs](scripts/dev.mjs) starts the server and Vite together.

## Verification

Run from the root after `pnpm install --frozen-lockfile`. The last line requires Chrome or Playwright Chromium. Run `pnpm --filter @kolko/web exec playwright install chromium` or set `PLAYWRIGHT_CHROME_PATH` to your Chrome executable. Each browser test starts a server with a fresh temporary SQLite database.

```sh
node --test .github/scripts/check-suppressions.test.mjs
node .github/scripts/check-suppressions.mjs --base origin/main
pnpm run check:core && pnpm run check:server && pnpm run check:web
pnpm run test:core && pnpm run test:server && pnpm run test:web
pnpm run build:web && pnpm run test:e2e
```
