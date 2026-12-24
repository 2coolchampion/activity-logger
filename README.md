# kolko v1

kolko is a local-first workspace for connected notes and files. Link one Entity under several parents, edit it on the Canvas and follow Backlinks in the PeekStack. The Command Palette lets you browse from Root Nodes or search titles, text and Traits.

## Quickstart

Use Node.js 26 LTS (see [`.node-version`](.node-version)) and the pnpm version pinned in `package.json`. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run seed
pnpm run dev
```

Open [127.0.0.1:5173](http://127.0.0.1:5173). Vite proxies `/api` to the local server on port 3001. Try opening the seeded `theme.ts` from **Design Assets** or **Kolko Architecture**. Both paths lead to the same Entity. See [web shortcuts](web/README.md).

Seeding is optional and skips a nonempty graph. Set `KOLKO_DATA_DIR` before seeding and starting to change where kolko stores `kolko.db` and `blobs/`. The default is `./.kolko-data`.

For a built app, stop the dev servers and run `pnpm start`. It builds the web client and serves it with the API at [127.0.0.1:3001](http://127.0.0.1:3001). The server has no authentication. Keep it local.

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
