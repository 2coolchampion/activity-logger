# Kolko web

From the repository root, run `pnpm install --frozen-lockfile` and `pnpm run dev:sandbox` for demo data or `pnpm run dev` for personal data. Open
[127.0.0.1:5173](http://127.0.0.1:5173). Vite proxies the API to the local
server. Use `pnpm start` to build and serve the app on port 3001.

Choose **New Entity** to start writing. Mark a **Root Node** to keep it
on the Canvas. Linking a child to multiple parents shares its Text Document.

The [Entity editor](src/entity/) autosaves drafts on the [Canvas](src/canvas/).
The PeekStack shows read-only previews. The [Command Palette](src/commands/)
supports browsing, title and text search, and actions.

- **Ctrl+/** opens search. Use **→** to browse children and **←** to go up.
- **Enter** opens the selection. **Shift+Enter** or right-click opens a Peek.
- **Ctrl+K** opens actions, including side-by-side view, theme and shortcuts.
- **Escape** leaves a field or dismisses the top layer.

Use **Cmd** in place of **Ctrl** on macOS. Run `pnpm run check:web`,
`pnpm run test:web`, then `pnpm run build:web && pnpm run test:e2e` with
Chrome or Playwright Chromium installed. Each browser test uses a new
temporary data directory.
