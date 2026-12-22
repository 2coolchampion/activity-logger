# Kolko web

From the repository root, run `npm install` and `npm run dev`. Open
[localhost:5173](http://127.0.0.1:5173). Vite proxies the API to the local
server. Use `npm start` to build and serve the app on port 3001.

Choose **New Entity** to start writing. Text saves automatically. Mark a
**Root Node** to keep it on the canvas. Link a child to multiple parents
to reach the same entity from different roots.

- **Ctrl+/** opens search. Use **→** to browse children and **←** to go up.
- **Enter** opens the selection. **Shift+Enter** or right-click opens a Peek.
- **Ctrl+K** opens actions, including side-by-side view, theme and shortcuts.
- **Escape** leaves a field or dismisses the top layer.

Use **Cmd** in place of **Ctrl** on macOS. Run `npm run check:web`,
`npm run test:web`, then `npm run build:web && npm run test:e2e` with
Chrome or Playwright Chromium installed. Each browser test uses a new
temporary data directory.
