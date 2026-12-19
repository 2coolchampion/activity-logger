import {
  capability,
  component,
  lessonOrder,
  type ActionId,
  type ComponentDoc,
  type ComponentId,
  type FeatureLesson,
  type LessonStep,
} from '@activity-logger/core/workspace';
import type { Workspace } from '../workspace/documents';

function doc(componentId: ComponentId, title: string, why: string, ...meanings: string[]): ComponentDoc {
  const spec = component(componentId)!;
  return {
    v: 1,
    componentId,
    title,
    why,
    actions: Object.keys(spec.actions),
    states: spec.states.map((id, i) => ({ id, meaning: meanings[i] })),
  };
}
export const docs = [
  doc(
    'palette.trigger',
    'Command Palette',
    'Search finds content. Actions runs commands. Switch tabs without losing your query.',
    'Ready for Search or Actions.',
    'A query is still filtering the Canvas.',
  ),
  doc(
    'palette.search',
    'Search Bar',
    'Combine words with #text, #voice or a visual facet. Include #turn to find individual conversation turns. Enable Offline related matches while online and wait for indexing before disconnecting.',
    'Enter a query.',
    'Your last filter can remain active.',
    'No visible matches.',
    'Choose a result.',
  ),
  doc(
    'palette.actions',
    'Actions',
    'Switch between System, Light and Dark. Diagnostics shows layout counts and timing. Copy debug snapshot copies aggregate data.',
    'Filter commands by name.',
    'Use the palette to run a command.',
  ),
  doc(
    'search.results',
    'Search Results',
    'Move through visible matches without leaving Search. Goals appear first.',
    'Try fewer words.',
    'One result is highlighted.',
    'Choose a matching Entity.',
  ),
  doc(
    'search.result',
    'Search Result',
    'Peek without replacing your active card, open here or open alongside a single focused card.',
    'Keyboard actions apply here.',
    'Already in focus.',
    'Available to open.',
  ),
  doc(
    'canvas',
    'Spatial Canvas',
    'Keep up to two notes in focus. Related items surround them. Escape unwinds overlays, Peek and search in that order.',
    'Create or open a note.',
    'One or two slots are occupied.',
    'Results are grouped by trait.',
  ),
  doc(
    'canvas.card',
    'Canvas Card',
    'Click a card to make it the slot that the next promotion replaces.',
    'Next Open replaces this slot.',
    'This slot stays put when the other is replaced.',
    'Available to promote.',
  ),
  doc(
    'canvas.close',
    'CardClose corner',
    'Hover over blank space at the top right. The close control yields to text, links and selections. Closing removes only the slot.',
    'Click to free the slot.',
    'Move over clear space or use keyboard focus.',
  ),
  doc(
    'peek.panel',
    'Peek',
    'Follow source links in nested previews. Use breadcrumbs to return, or promote to Center Focus.',
    'Dismiss to reveal the previous layer.',
    'The underlying view is active.',
  ),
  doc(
    'status.pill',
    'Status Pill',
    'Sign in with an owner code. Available commands depend on permissions. Refresh to check access. Sign out on a shared device. Cached access ends at session expiry.',
    'Green dot means online with a successful pull.',
    'Red dot means offline or sync failed. Only the last authorized copy is available.',
    'Muted dot means checking access and updates.',
    'The shield signals protection. Streamer Mode withholds presence IDs and private media. Note text can remain visible. Narrow access hides the collection. Both clear offline search.',
  ),
  doc(
    'quick.create',
    'Quick Create',
    'Type or paste text. Drop one supported image or M4A. Advanced accepts ordered chat turns as JSON. Save requires a connection and permission.',
    'Choose a source type.',
    'Review before saving or retrying.',
  ),
  doc(
    'source.details',
    'Source details',
    'Preview authorized media here. If enrichment fails, check access and retry from Details. External processing requires separate permission.',
    'Expand for source information.',
  ),
  doc(
    'memory.icon',
    'Memory Icon',
    'Recognize a note at a glance. Choose a material or silhouette, a private image or static SVG.',
    'Automatic replacement is blocked until unlocked.',
    'Automatic changes are allowed.',
  ),
  doc(
    'keys.help',
    'Keybinding Help',
    'Which-key shows shortcuts available here. After a chord prefix it shows possible continuations.',
    'These actions match this context.',
    'Invoke help to see available bindings.',
    'Finish the chord before timeout.',
  ),
  doc(
    'keys.editor',
    'Keyboard Shortcuts',
    'Record a sequence and narrow its When expression. Compare device drafts with the synced revision before publishing.',
    'Press the desired keys.',
    'Resolve overlapping or reserved keys before saving.',
    'Choose an action to rebind.',
  ),
  doc(
    'keys.debugger',
    'Context & Key Debugger',
    'Check the active context and why a shortcut was blocked. Editor typing is excluded.',
    'Tracking eligible keystrokes locally.',
    'No trace is being collected.',
  ),
  doc(
    'goal.dialog',
    'Create Goal',
    'Use Quick Create to name a #goal. Enable synced workspace first.',
    'Choose a unique, recognizable title.',
    'No Goal draft is open.',
  ),
  doc(
    'goal.canvas',
    'Goal Graph',
    'Pan the background and zoom to explore. Add existing Entities to share them across Goals. Each Goal keeps its own positions and links. Offline graphs are read-only.',
    'No members yet.',
    'Explore members or return with Back.',
  ),
  doc(
    'goal.node',
    'Workflow node',
    'Peek at a member or drill into a nested Goal. Removing a membership leaves the original Entity intact.',
    'Move with the handle or arrow keys.',
    'Choose a node to preview.',
  ),
  doc(
    'goal.connector',
    'Conditional connector',
    'Connect two members in order. Label the arrow and optionally describe a condition. Conditions never execute automation.',
    'Edit the label and condition.',
    'The arrow shows direction.',
  ),
  doc(
    'learn.list',
    'Feature List',
    'Watch a simulation, Practice by doing, or explicitly Start onboarding to keep real changes.',
    'Browse by component or end-to-end flow.',
  ),
  doc(
    'learn.inspector',
    'Component Inspector',
    'Select a control to see its purpose, current state and local lessons.',
    'Clicks inspect without activating the control.',
  ),
];

function step(
  target: ComponentId,
  action: ActionId,
  prompt: string,
  input: LessonStep['input'] = 'pointer',
): LessonStep {
  const { expect, fill } = capability(target, action)!;
  return { target, action, prompt, expect, input: fill ? 'form' : input, ...(fill ? { fill } : {}) };
}
let order = 0;
function lesson(
  slug: string,
  title: string,
  summary: string,
  fixture: FeatureLesson['fixture'],
  steps: LessonStep[],
  group: FeatureLesson['group'] = 'component',
): FeatureLesson {
  const live = fixture === 'live';
  return {
    v: 1,
    slug,
    title,
    summary,
    fixture,
    steps,
    group,
    components: [...new Set(steps.map((s) => s.target))],
    flow: slug,
    released: '2026-12-18',
    order: order++,
    kind: live ? 'onboarding' : 'demo',
    defaultMode: live || steps.some((s) => s.input === 'key') ? 'active' : 'passive',
  };
}
const query = step(
  'palette.search',
  'query.fill',
  'Select the search field to try #voice boat. The related Croatian match is čamac.',
);
const peek = step(
  'search.result',
  'result.peek',
  'Preview the selected result without disturbing your slots.',
  'key',
);
const closePeek = step('peek.panel', 'layer.dismiss', 'Close just the Peek. The search remains.', 'key');
const clear = step('canvas', 'layer.dismiss', 'Clear the search to return to your original slots.', 'key');
const alongside = step(
  'search.result',
  'result.alongside',
  'Open alongside to keep your first note in view.',
);
const activate = step(
  'canvas.card',
  'card.activate',
  'Select the first card. The next Open will replace only that slot.',
);
const corner = step(
  'canvas.close',
  'card.close',
  'Move to clear space in the upper right and close the card. Text beneath the pointer stays selectable.',
);
const status = step(
  'status.pill',
  'status.open',
  'Open the dot to check sync. Green means online, red means offline or failed, muted means checking.',
);
const keys = step(
  'keys.help',
  'keys.help',
  'Choose Keybinding Help (which-key) from Actions to see shortcuts for the current context.',
);
const editor = step(
  'keys.editor',
  'keys.edit',
  'Open Keyboard Shortcuts. Review the recorder and When column, then close the editor to continue.',
);
const debug = step(
  'keys.debugger',
  'keys.debug',
  'Choose Context & Key Debugger from Actions to see why a shortcut runs or is blocked.',
);
const search = step('palette.trigger', 'palette.search', 'Open Search to find notes and Goals.');
const actions = step(
  'palette.actions',
  'palette.actions',
  'Switch to Actions to run commands instead of searching content.',
);
const attach = step(
  'goal.canvas',
  'goal.attach',
  'Use Add to Workflow and choose the note you saved. Other Goals can share this same note.',
);
const condition = step(
  'goal.canvas',
  'condition.add',
  'Choose Add to Workflow, Quick Create, Condition. Name the decision and create it.',
);
const connect = step(
  'goal.connector',
  'connector.save',
  'Use Connect to… from the condition, choose your note, enter a label and an optional condition, then Save connector.',
);
const drill = step('goal.node', 'goal.open', 'Drill into the nested Goal to see its own graph.');
const back = step('goal.canvas', 'goal.back', 'Use Back to restore the previous view and camera.');
const saveNote = step(
  'quick.create',
  'note.save',
  'Open Quick Create. Write a text note in your own words and choose Save source.',
);
const goal = step(
  'goal.dialog',
  'goal.save',
  'Choose Create Goal from Actions. Give your new Goal a title and create it.',
);
const graph = [goal, attach, condition, connect];
const find = step(
  'search.result',
  'result.peek',
  'Return to Search, type words from your first note and choose Peek.',
);
const open = step('search.result', 'result.open', 'Open the result in the active slot.');
export const lessons = [
  lesson(
    'mouseless',
    'Mouseless navigation',
    'Search → Peek → close Peek → clear search. Repeat once from memory without key hints.',
    'search',
    [peek, closePeek, clear],
    'flow',
  ),
  lesson(
    'related',
    'Bilingual related search',
    'Try #voice boat → čamac. Enable Offline related matches online first for EN/HR search offline.',
    'search',
    [query],
  ),
  lesson(
    'palette',
    'Command Palette · Search and Actions',
    'Find content, then switch to commands without losing the query.',
    'canvas',
    [search, actions],
    'flow',
  ),
  lesson(
    'search',
    'Open Search',
    'Use the palette to find a note or Goal. Filter with a trait or a visual facet.',
    'canvas',
    [search],
  ),
  lesson(
    'commands',
    'Open Actions',
    'Switch from results to workspace commands. Find System, Light and Dark under Theme.',
    'search',
    [actions],
  ),
  lesson('select-result', 'Move through results', 'Move the selection before opening a match.', 'search', [
    step('search.results', 'result.next', 'Move down to the next match.', 'key'),
  ]),
  lesson('preview', 'Peek a search result', 'Preview a note while keeping your place.', 'search', [
    { ...peek, input: 'pointer' },
  ]),
  lesson('layer', 'Leave a Peek', 'Return to the underlying search without clearing the query.', 'search', [
    { ...closePeek, input: 'pointer' },
  ]),
  {
    ...lesson(
      'open-two-notes-side-by-side',
      'Open two notes side-by-side',
      'With one note open in center view, open Search and select a second note. Press Alt+Enter or click Alongside to see both notes side-by-side.',
      'search',
      [
        { ...alongside, prompt: 'Click Open alongside to keep the first note in view.' },
        { ...activate, prompt: 'Select the first note to focus it while both notes stay open.' },
      ],
    ),
    released: '2026-12-19',
  },
  lesson(
    'slots',
    'Canvas focus and slot replacement',
    'Open alongside, activate the other slot, then replace just that card.',
    'search',
    [alongside, activate, search, open],
    'flow',
  ),
  lesson(
    'activate',
    'Choose a focus slot',
    'Activate the other card to choose which note the next promotion replaces.',
    'canvas',
    [activate],
  ),
  lesson(
    'corner',
    'Invisible CardClose corner',
    'Close a card without deleting the note or blocking text selection.',
    'canvas',
    [corner],
  ),
  lesson(
    'status',
    'Status and privacy',
    'Check sync and learn how Streamer Mode and Narrow access protect the Canvas.',
    'canvas',
    [status],
  ),
  lesson(
    'create',
    'Quick Create a note',
    'Start with text. You can also drop an image or M4A, or import chat JSON in Advanced.',
    'empty',
    [
      step(
        'quick.create',
        'create.fill',
        'Click the text field to fill a sample note. Nothing will be uploaded.',
      ),
    ],
  ),
  lesson(
    'icon',
    'Recognize a Memory Icon',
    'Customize a silhouette and lock it against automatic changes.',
    'canvas',
    [
      step(
        'memory.icon',
        'icon.edit',
        'Choose a silhouette to lock your Memory Icon. Unlock it to allow automatic updates.',
      ),
    ],
  ),
  lesson(
    'help',
    'Contextual which-key',
    'See shortcuts in the current context and continuations after a prefix.',
    'canvas',
    [keys],
  ),
  lesson(
    'editor',
    'Keyboard Shortcuts editor',
    'Record shortcuts, resolve conflicts and compare drafts.',
    'canvas',
    [editor],
  ),
  lesson(
    'debug',
    'Context and Key Debugger',
    'Understand a blocked chord without recording editor text.',
    'canvas',
    [debug],
  ),
  lesson('goal', 'Create a Goal', 'Name a #goal in Quick Create to start a Workflow Graph.', 'empty', [
    step('goal.dialog', 'goal.fill', 'Select the Goal title field to give the project a name.'),
  ]),
  lesson('members', 'Shared nodes', 'Add an existing note to this Goal without copying it.', 'workflow', [
    attach,
  ]),
  lesson(
    'link',
    'Conditional connectors',
    'Send a labeled arrow from a condition to a note. Conditions are descriptive only.',
    'workflow',
    [connect],
  ),
  lesson(
    'drill',
    'Explore a nested Goal',
    'Open a member Goal without losing your place in the parent Workflow.',
    'workflow',
    [drill],
  ),
  lesson(
    'nested',
    'Nested Goals',
    'Drill into a nested Goal and return to the parent camera.',
    'workflow',
    [drill, back],
    'flow',
  ),
  lesson(
    'inspect',
    'Component Inspector',
    'Inspect a control without activating it. Arrows explore parents and children.',
    'canvas',
    [
      step(
        'learn.inspector',
        'inspector.open',
        'Choose Inspect UI Element and point at a control to see contextual help.',
      ),
    ],
  ),
  lesson(
    'library',
    'Feature List and demo controls',
    'Watch, pause, replay or stop a simulation. Practice waits for your input.',
    'canvas',
    [step('learn.list', 'lessons.open', 'Open the Feature List to find lessons by component or by flow.')],
  ),
  lesson(
    'owner-onboarding',
    'Owner Feature Onboarding (This Sprint)',
    'Explore the workspace, create real notes and a connected Goal, then inspect status.',
    'live',
    [
      step(
        'palette.actions',
        'theme.choose',
        'Open Actions and choose System, Light or Dark. Close the palette to continue.',
      ),
      status,
      search,
      actions,
      saveNote,
      {
        ...alongside,
        prompt: 'Use Search to open a different note alongside. If needed create another note first.',
      },
      activate,
      { ...corner, target: 'canvas.card' },
      find,
      closePeek,
      clear,
      keys,
      editor,
      debug,
      ...graph,
      step(
        'goal.canvas',
        'goal.attach',
        'Add a nested Goal via Add to Workflow and Quick Create or select an existing Goal.',
      ),
      drill,
      back,
      step(
        'status.pill',
        'status.inspect',
        'Choose Inspect UI Element in Actions and select the Status Pill.',
      ),
      step(
        'learn.list',
        'lesson.watch',
        'Watch a status lesson through to the end. Return to your saved Goal. Privacy and offline checks are optional.',
      ),
    ],
    'flow',
  ),
  lesson(
    'new-user-onboarding',
    'New User Onboarding',
    'Create your first note → organize a Goal → search → Peek → open on Canvas.',
    'live',
    [
      saveNote,
      ...graph,
      back,
      find,
      step('peek.panel', 'layer.dismiss', 'Dismiss Peek to return to your search.', 'key'),
      { ...open, prompt: 'Open Search again and open your first note in Center Focus.' },
    ],
    'flow',
  ),
].sort(lessonOrder);

export function directory(workspace?: Workspace) {
  const documents = new Map(docs.map((d) => [d.componentId, d]));
  const rows = new Map(lessons.map((l) => [l.slug, l]));
  for (const { trait_name, data } of workspace?.records ?? []) {
    if (trait_name === '#component-doc' && data && 'componentId' in data)
      documents.set(data.componentId, data);
    // Only local code can define or replace a persistent walkthrough.
    if (
      trait_name === '#feature-lesson' &&
      data &&
      'slug' in data &&
      data.kind === 'demo' &&
      rows.get(data.slug)?.kind !== 'onboarding'
    )
      rows.set(data.slug, data);
  }
  return { documents, rows: [...rows.values()].sort(lessonOrder) };
}
export type Directory = ReturnType<typeof directory>;
