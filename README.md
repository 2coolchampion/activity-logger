# kolko v1

kolko is a local-first workspace for connected notes and files. Link one Entity under several parents, edit it on the Canvas and follow Backlinks in the PeekStack. The Command Palette lets you browse from Root Nodes or search titles, text and Traits.

## Quickstart

Use Node.js 22.x (22.18.0 or later). Run these commands from the repository root.

```sh
npm install
npm run seed
npm run dev
```

Open [127.0.0.1:5173](http://127.0.0.1:5173). Vite proxies `/api` to the local server on port 3001. Try opening the seeded `theme.ts` from **Design Assets** or **Kolko Architecture**. Both paths lead to the same Entity. See [web shortcuts](web/README.md).

Seeding is optional and skips a nonempty graph. Set `KOLKO_DATA_DIR` before seeding and starting to change where kolko stores `kolko.db` and `blobs/`. The default is `./.kolko-data`.

For a built app, stop the dev servers and run `npm start`. It builds the web client and serves it with the API at [127.0.0.1:3001](http://127.0.0.1:3001). The server has no authentication. Keep it local.

## Repository layout

- [packages/text-stream](packages/text-stream/src/) defines the Text Stream contract and Loro CRDT adapter.
- [packages/core](packages/core/) provides graph types, cycle detection, layout and redaction helpers.
- [packages/server](packages/server/src/) serves HTTP, stores the graph and text in SQLite, indexes search with FTS5 and manages file attachments.
- [web](web/) contains the React UI, Vite configuration and Playwright tests.
- [scripts/dev.mjs](scripts/dev.mjs) starts the server and Vite together.

## Verification

Run from the root. The last line requires Chrome or Playwright Chromium. Set `PLAYWRIGHT_CHROME_PATH` for a custom executable. Each browser test starts a server with a fresh temporary SQLite database.

```sh
node --test .github/scripts/check-suppressions.test.mjs
node .github/scripts/check-suppressions.mjs --base origin/main
npm run check:text-stream && npm run check:core && npm run check:server && npm run check:web
npm run test:text-stream && npm run test:core && npm run test:server && npm run test:web
npm run build:web && npm run test:e2e
```

The Git tag `archive/activity-logger-pre-pivot` preserves pre-pivot history.
