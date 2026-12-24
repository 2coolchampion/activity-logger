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

Set `KOLKO_BACKUP_DIR` to a folder outside the workspace for local backups. For Google Drive, install rclone and configure a Drive remote named `gdrive` with your own OAuth client and the `drive.file` scope.

```sh
brew install rclone
rclone config
export KOLKO_BACKUP_REMOTE=gdrive:kolko-backup
```

`KOLKO_BACKUP_REMOTE` takes precedence over `KOLKO_BACKUP_DIR`. Run `pnpm run backup` for the personal workspace or `pnpm run backup -- --dir <directory>` for another source. SQLite's `VACUUM INTO` captures committed changes while the server is running. Let attachment uploads and removals finish first.

Each destination stores immutable attachments once under `blobs/<uuid>`. Each UTC snapshot under `snapshots/YYYY-MM-DD_HH-MM-SS/` contains a full `kolko.db` and a `manifest.json` with sizes and SHA-256 hashes. The manifest is written last and marks the snapshot complete. Keep the shared blobs even after deleting attachments locally. Older snapshots may still need them.

Backups skip unchanged content, including when you only opened cards. The source's local `.last-backup.json` tracks the last successful destination and digest. Use `pnpm run backup -- --force` to take another snapshot. With a destination configured, `pnpm run dev` starts a backup in the background and allows up to 15 seconds for another after graceful shutdown. Press Ctrl+C twice to exit immediately. Automatic backups skip `.kolko-sandbox`. Manual sandbox backups require `--allow-sandbox`.

## Restore & disaster recovery

Stop kolko before replacing a workspace. With the backup destination configured, list snapshots newest first, then restore the latest complete snapshot or select a name from the list.

```sh
pnpm run restore -- --list
pnpm run restore -- --to ./recovered
pnpm run restore -- --snapshot 2026-12-24_20-00-00 --to ./older
```

Omit `--to` to restore into `./.kolko-data`. Restore skips incomplete snapshots when choosing the latest. It checks hashes, sizes, SQLite integrity, foreign keys and referenced attachments before writing to the target. A nonempty target requires `--force`, which replaces the database and blobs and removes stale SQLite sidecars and backup state. Use an empty directory to inspect a recovery safely.

**Before changing Macs**, save the Google Cloud Project ID, OAuth `client_id`, OAuth `client_secret` and exact remote path (such as `gdrive:kolko-backup`) in a password manager. The [Drive file scope](https://rclone.org/drive/#making-your-own-client-id) limits access to files authorized for that app. A different OAuth client from a new project cannot see the original client's backups automatically, even with the same Google account. External OAuth apps left in **Testing** get [refresh tokens that expire after seven days](https://developers.google.com/identity/protocols/oauth2#expiration). Reauthorize with `rclone config reconnect gdrive:`.

**On a new Mac**, follow Quickstart through dependency installation. Install rclone, recreate `gdrive` with the original client credentials, scope and Google account, then export the saved remote path as above. Run `pnpm run restore -- --list`, then `pnpm run restore` before starting kolko.

**Emergency fallback** if rclone access is lost, open [Google Drive](https://drive.google.com), find the newest snapshot containing `manifest.json`, and download its `kolko.db` and the shared `blobs/` folder. Unzip as needed into an empty workspace so you have `./.kolko-data/kolko.db` and `./.kolko-data/blobs/<uuid>`. This bypasses automatic validation.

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
