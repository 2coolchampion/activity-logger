# Throwaway live editing experiment

Use a disposable local Worker and fictional text to compare live revision notifications with Yjs updates to a shared note. The journal and sync app use their existing paths.

## Run the evidence

Use Node.js 22 or later. Set `CHROMIUM_PATH` to an installed Chromium executable if it differs from `/usr/bin/chromium`.

```sh
npm ci
npm run exercise
```

The runner creates a temporary SQLite-backed Durable Object store and two independent Chromium user-data directories. It restarts one profile and the local Worker using their original directories, then removes all three after the run. The two test roles use fixed synthetic tokens and the Worker listens on loopback.

For free play, run `npm run demo` and open these in separate browser profiles.

- Revision notifications use `http://127.0.0.1:8787/?room=revision-demo&client=a` and `http://127.0.0.1:8787/?room=revision-demo&client=b`.
- Shared note updates use `http://127.0.0.1:8787/?room=crdt-demo&client=a` and `http://127.0.0.1:8787/?room=crdt-demo&client=b`.

Go online once in each profile to load the initial note, then go offline. Edit and save once in each profile. Go online and send the pending edit from each profile in turn. Use a fresh room suffix to replay from the same initial note. The free-play command uses Wrangler's local scratch storage under `.wrangler/`.

The exercise compares overlapping inserts and competing changes to a number, offline reconnect orders, preserved conflicts after reload, Unicode and inline bold, duplicate Yjs updates, edits against retired identities, stale deletion, expired access, and interruption before commit and after commit with a lost reply. Metrics cover a separate run of four accepted saves. Hosted charging and native-client compatibility require separate measurements.
