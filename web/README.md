# Offline related matches in Canvas

Open `/?canvas=1&phase2=1` online and sign in with restricted owner access.
In **Library**, enable **Offline related matches** and wait for **Offline search
ready**. The option starts off and appears only when the Worker advertises both
`source_list` and `read_skill` to the session. It does not invoke a skill or
grant permission to use a hosted model.

After the shell installs, reload offline in the same tab. Use **Cmd+K** or
**Ctrl+K** to search, arrow keys to select and **Shift+Enter** to Peek. A query
like `#voice boat` can find a transcript containing “čamac”. Exact words and
facets work immediately. Related matches join them after a short pause.
Online search continues to use Phase 2.

This local encoder matches word fragments and a small hand-written set of
English and Croatian synonyms. It can miss paraphrases and return unrelated
matches. It uses 384 signed bytes per vector plus scale and metadata, separate
from the 512-dimensional provider space. Each build considers the first 512
ready projections with complete dependencies in library order, excluding
sources with more than 64 direct dependencies. It uses visual tags and up to
4,096 UTF-16 code units of projected text or transcript per item, capped at
6,144 combined. Longer text remains available to lexical search.

Offline access reflects the last authorized sync until session expiry. Remote
changes take effect on reconnect. Narrow access, Streamer Mode and signing out
clear the index. To remove it manually, uncheck the option. If the index is
missing or damaged, reconnect and enable it again. **Refresh library** rebuilds
an enabled index from current projections. The service worker caches only
the application shell and static assets.

## Local verification

Run `npm run build:web` from the repository root. With Chrome available, run
`npm run test:e2e -- phase3-offline.spec.ts --retries=0` from `web/`. The tests
use synthetic restricted projections and local HTTP and WebSocket doubles.
They do not measure retrieval quality on a real library or verify live grants.
