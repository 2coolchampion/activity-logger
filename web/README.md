# Activity Logger on the web

Open `/` online and sign in with the owner code. Canvas is the only web entry
point. Serve the built app and Worker on the same origin. The session needs
restricted access and the `source_list` action. See the [Worker setup](../agent-access/README.md)
for deployment and permissions.

## Canvas controls

Click **Search or run an action** or press **Ctrl+/** to search. Use **Ctrl+K**
for **Actions**. On macOS use **Cmd** in place of **Ctrl**. Each mode keeps its
own draft while the palette is open. Action filters run locally.

- Use the arrow keys to select a result. **Enter** replaces the active card.
  **Alt+Enter** opens a second card alongside the first. Click a card to
  choose which slot the next result replaces.
- Use **Shift+Enter** or right-click to Peek. Follow source links to open
  another Peek. **Esc** dismisses the top dialog, then each Peek, then the
  active visible card or retained search, one step per press.
- Hover over free space at the upper-right corner to close a card. The control
  yields to text, media and selections. Keyboard users can Tab to Close.
  Touch users can use **Close card** at the end of the card.
- Open **Quick Create** from Actions or press **Alt+N** outside an editor.
  Type or paste text, or drop, paste or choose a single PNG, JPEG, WebP,
  AVIF, still JXL (up to 20 MB) or M4A (up to 32 MiB). **Advanced** supports
  ordered chat JSON, existing graph text and versioned source replacement.
  Retry an interrupted save before editing to replay the same operation.
- **Actions** includes privacy, theme, sync and sign-out controls. System
  follows the OS. Explicit themes persist on this device when storage is
  available. **Diagnostics** can copy aggregate workspace counts, layout
  timing, ranking score and mode flags on request.
- The bottom-left dot shows the last sync state. Green means synced, muted
  means checking, and red means offline or a failed sync. Click it for details
  and refresh. A shield marks an active privacy setting.

## Keyboard shortcuts and workspace sync

Press **?** outside a text field for shortcuts available here. Search has a
**?** button so you can type punctuation into the query. Press the first key
of a two-stroke shortcut to see continuations. You have 900 ms for the second
stroke. **Esc** cancels help or a pending chord.

Open **Actions → Keyboard Shortcuts** to record a binding, narrow it with a
condition such as `cardFocused && online`, or reset it. The pointer route is
**Search or run an action → Actions**. It stays available if you rebind the
palette. **Context & Key Debugger** shows the current flags and up to 100
recent events outside editors. Closing the panel clears the history. Copy
exports flags and aggregate counts only.

**Enable synced workspace** asks for confirmation before creating missing
definitions. It requires an owner session with graph read, graph write and
schema write. Sign-in only reads documents. The v1 global eager Traits are
`#verifier-spec`, `#keymap-config`, `#goal`, `#condition`, `#component-doc` and
`#feature-lesson`. Each target links to its verifier via `verified_by` with
contract 1. The default profile contains the complete binding list. An
incompatible schema stops provisioning. Missing or invalid documents fall
back to bundled shortcuts. Check the editor for repair diagnostics.

With an older Worker, an unprovisioned journal or an offline connection,
**Save on this device** keeps a draft for this session. Reopen Keyboard
Shortcuts after reconnecting to compare and publish it. If the synced revision
changed, choose the synced version or review and reapply the entire draft
before publishing. Privacy modes, changes in access, expiry and sign-out
clear the local copy.

## Learn the workspace

In **Actions → Feature List / Changelog**, browse by component or user flow.
Search for a feature or a current shortcut. **Watch** uses sample data and
optional voice narration for shipped text. **Practice** waits for your click
or shortcut. Keyboard lessons repeat without hints. Stop with **Shift+Esc**
even when the lesson expects **Esc**. Both modes return to your live view.

Use **Inspect UI Element / Contextual Help** (default **Alt+I** outside an
editor) or toggle **Contextual Help Bubbles**. Point or Tab to a control,
use left and right to move between parent and child, then press Enter.
The card explains its state and lists only local lessons.

**Enable synced workspace** also installs missing component docs and lessons,
preserving existing revisions. Older Workers use the bundled library.
Under **By user flow**, **Start (Saves Changes)** begins Owner Feature
Onboarding or New User Onboarding. Work online and confirm each save in the
usual form. Stopping keeps saved changes. Starting again in the same tab
resumes from the last confirmed step when the referenced items remain visible.

## Offline related matches

In **Actions**, enable **Offline related matches** and wait for **Offline search
ready**. The option starts off and appears only when the Worker advertises both
`source_list` and `read_skill` to the session. It does not invoke a skill or
grant permission to use a hosted model.

After the shell installs, reload offline in the same tab. Use **Cmd+/** or
**Ctrl+/** to search, arrow keys to select and **Shift+Enter** to Peek. A query
like `#voice boat` can find a transcript containing “čamac”. Exact words and
facets work immediately. Related matches join them after a short pause.
Online search uses the Worker.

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
clear the index. To remove it manually, toggle the action off. If the index is
missing or damaged, reconnect and enable it again. **Refresh library** rebuilds
an enabled index from current projections. The service worker caches only
the canonical HTML shell at `/` and the build’s static assets. It skips the
`/index.html` redirect, API responses and private media. Reload `/` in the same tab to use the
cached copy. Signing out clears the IndexedDB replica and search index,
even if the server cannot be reached.

## Presence and permissions

When the Worker advertises `read_skill`, Canvas automatically connects to
presence. Active tabs publish permitted graph IDs for focus, Peek and visible
cards. Streamer Mode and Narrow access withhold these IDs. Blur clears focus
while the connected tab retains its privacy setting. Capture requires a
separate authorized request.

**Allow automation execution, including Sensor refresh and skill deployment**
starts unchecked. Eligible Memory Icon generation and canaries also require
private media, provider and administration grants. Processing may incur charges.
**Actions → Memory Icon settings** shows the controls available to this session.
Goal editing is independent of these grants.

## Goal Workflows

Enable synced workspace once, then choose **Goal** in Quick Create. Open a
Goal from Search to see its Workflow. **Add to Workflow** searches permitted
Entities or creates a new member. Select a card to Peek, or double-click a
nested Goal or choose **Drill** to open it. Back and breadcrumbs restore
earlier views. Drag the background to pan and use the wheel or pinch to zoom.

Drag a move handle or focus it and use arrow keys. Drag the output handle
onto another card or choose **Connect to…** to label a direction and add an
optional condition. Select its label to edit or delete the connector.
Removing a member preserves the Entity and its other memberships.

Global v1 `#goal` records hold a title and icon. Global v1 `#condition`
records hold a reusable description. Each Goal scopes v1 `goal_member`
positions in world pixels and `goal_link` labels and optional conditions.
These descriptions never execute. Older Workers without workspace discovery
retain the Spatial Canvas. Offline Workflows are read-only. Privacy modes
clear the workspace cache. Presence omits Workflow focus and members.

## Local verification

Run `npm run build:web` from the repository root. With Chrome available, run
`npm run test:e2e -- phase3-offline.spec.ts --retries=0` from `web/`. The tests
use synthetic restricted projections and local HTTP and WebSocket doubles.
They do not measure retrieval quality on a real library or verify live grants.

## Install artwork

From `web/`, run `node scripts/build-icons.mjs <app-master> <favicon-master>`
with Python 3 and Pillow installed. Pass the original square glass-brain and
neuron masters in that order. The script checks the PNG dimensions, alpha
and ICO sizes. The build hashes the public files, HTML and service worker
along with the bundled asset names to version the offline cache.
