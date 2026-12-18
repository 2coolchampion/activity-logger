import {
  defaultContext,
  type FeatureLesson,
  type LessonExpectation,
  type LessonStep,
  type KeyContext,
} from '@activity-logger/core/workspace';
import { initialState, navigate } from '../canvas/navigation';

export const sampleQuery = '#voice boat';
export const sampleText = 'Pack a jacket';
export const sampleGoal = 'Weekend trip';
function fixture(row: FeatureLesson) {
  const first = row.steps[0];
  const search = row.fixture === 'search';
  const peek = first.target === 'peek.panel';
  const canvas = navigate(initialState, {
    type: 'remote',
    ids:
      row.fixture === 'empty'
        ? []
        : first.action === 'card.activate'
          ? ['Itinerary', 'Lake map']
          : ['Itinerary'],
  });
  return {
    canvas:
      search && first.action !== 'query.fill'
        ? navigate(canvas, { type: 'query', value: sampleQuery })
        : canvas,
    palette: search && !peek ? ('search' as const) : ('closed' as KeyContext['paletteMode']),
    peek,
    selection: 0,
    field: '',
    panel: '',
    depth: row.fixture === 'workflow' ? 1 : 0,
    members: first.action === 'goal.attach' ? ['Ready?'] : ['Ready?', sampleText],
    connector: '',
  };
}
export type Scene = ReturnType<typeof fixture>;
export function keyContext(scene: Scene): KeyContext {
  const { canvas, palette, peek, depth } = scene;
  return {
    ...defaultContext,
    demoActive: true,
    canvas: !depth,
    goalGraphOpen: !!depth,
    cardFocused: !!canvas.activeId && !canvas.query,
    editorFocused: palette !== 'closed',
    paletteOpen: palette !== 'closed',
    paletteMode: palette,
    hasResults: palette !== 'closed',
    hasQuery: !!canvas.query,
    peekOpen: peek,
  };
}
export function practice(row: FeatureLesson) {
  if (row.kind !== 'demo') throw Error('Live steps cannot run in a fixture');
  let scene = fixture(row);
  function execute(step: LessonStep): LessonExpectation | undefined {
    const s = (scene = { ...scene, members: [...scene.members] });
    const note = s.selection ? 'Boat checklist' : 'Čamac na jezeru';
    switch (step.action) {
      case 'result.peek':
        if (s.palette !== 'search') return;
        s.peek = true;
        s.palette = 'closed';
        return 'peek.opened';
      case 'layer.dismiss':
        if (s.peek) {
          s.peek = false;
          return 'peek.closed';
        }
        if (s.palette !== 'closed') {
          s.palette = 'closed';
          return 'palette.closed';
        }
        if (s.canvas.query) {
          s.canvas = navigate(s.canvas, { type: 'escape' });
          return 'query.cleared';
        }
        return;
      case 'query.fill':
        s.canvas = navigate(s.canvas, { type: 'query', value: sampleQuery });
        return 'query.changed';
      case 'create.fill':
        s.field = sampleText;
        return 'create.changed';
      case 'goal.fill':
        s.field = sampleGoal;
        return 'goal.changed';
      case 'palette.search':
        s.palette = 'search';
        return 'palette.opened';
      case 'palette.actions':
        s.palette = 'actions';
        return 'palette.opened';
      case 'result.prev':
      case 'result.next':
        s.selection = 1 - s.selection;
        return 'result.selected';
      case 'result.alongside':
      case 'result.open': {
        const alongside = step.action === 'result.alongside';
        const next = navigate(s.canvas, { type: alongside ? 'alongside' : 'promote', id: note });
        if (next === s.canvas) return;
        s.canvas = next;
        s.palette = 'closed';
        s.selection = 1;
        return alongside ? 'result.alongside' : 'result.opened';
      }
      case 'card.activate':
        s.canvas = navigate(s.canvas, { type: 'activate', id: s.canvas.focusIds[0] });
        return 'card.active';
      case 'card.close':
        if (!s.canvas.activeId) return;
        s.canvas = navigate(s.canvas, { type: 'close', id: s.canvas.activeId });
        return 'card.closed';
      case 'goal.attach':
        s.members.push(sampleText);
        return 'member.added';
      case 'connector.save':
        s.connector = 'Pack · if cold';
        return 'connector.saved';
      case 'goal.open':
        s.depth++;
        return 'goal.opened';
      case 'goal.back':
        if (s.depth) {
          s.depth--;
          return 'goal.closed';
        }
        return;
      case 'status.open':
        s.panel =
          'Synced · Online. Streamer Mode withholds presence IDs and private media. Note text can remain visible. Narrow access hides the collection.';
        return 'status.opened';
      case 'icon.edit':
        s.panel = 'Memory Icon · Project · Locked';
        return 'icon.changed';
      case 'keys.help':
        s.panel = 'Keybinding Help · Shortcuts depend on focus. Start a chord to show continuations.';
        return 'keys.opened';
      case 'keys.edit':
        s.panel = 'Keyboard Shortcuts · Record keys → Check When → Compare and publish';
        return 'keys.editor.opened';
      case 'keys.debug':
        s.panel = 'Context & Key Debugger · Canvas active · Editor unfocused';
        return 'keys.debugger.opened';
      case 'inspector.open':
        s.panel = 'Inspect UI Element · Select a control to view its state and lessons.';
        return 'inspector.opened';
      case 'lessons.open':
        s.panel = 'Feature List · Watch (Passive) or Practice (Active)';
        return 'lessons.opened';
    }
  }
  return {
    kind: 'demo' as const,
    read: () => scene,
    reset() {
      scene = fixture(row);
    },
    execute,
  };
}
export function supported(row: FeatureLesson) {
  if (row.kind === 'onboarding') return true;
  const adapter = practice(row);
  return row.steps.every((step) => adapter.execute(step) === step.expect);
}
