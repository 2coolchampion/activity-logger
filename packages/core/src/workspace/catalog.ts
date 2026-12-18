export const catalogVersion = 1 as const;
export const contextKeys = {
  boolean: [
    'canvas',
    'cardFocused',
    'editorFocused',
    'peekOpen',
    'paletteOpen',
    'goalGraphOpen',
    'demoActive',
    'inspectorActive',
    'hasResults',
    'hasQuery',
    'online',
    'masked',
  ],
  paletteMode: ['closed', 'search', 'actions'],
} as const;
export type BooleanKey = (typeof contextKeys.boolean)[number];
export type PaletteMode = (typeof contextKeys.paletteMode)[number];
export type KeyContext = Record<BooleanKey, boolean> & { paletteMode: PaletteMode };
export const defaultContext: Readonly<KeyContext> = Object.freeze({
  canvas: true,
  cardFocused: false,
  editorFocused: false,
  peekOpen: false,
  paletteOpen: false,
  goalGraphOpen: false,
  demoActive: false,
  inspectorActive: false,
  hasResults: false,
  hasQuery: false,
  online: true,
  masked: false,
  paletteMode: 'closed',
});

export function possibleContext(context: KeyContext) {
  return (
    context.paletteOpen === (context.paletteMode !== 'closed') && !(context.goalGraphOpen && context.canvas)
  );
}

const searchResults = "paletteOpen && paletteMode == 'search' && hasResults && !masked";
const results = 'paletteOpen && hasResults && !masked';
const outside = '!editorFocused && !paletteOpen && !masked';

function action<const Id extends string>(
  id: Id,
  label: string,
  category: string,
  guard: string,
  keys: string[] = [],
  reserved = false,
) {
  return Object.freeze({ id, label, category, guard, defaultKeys: Object.freeze(keys), reserved });
}

// Guard expressions are owned by the application. A binding can only narrow them.
export const actionCatalog = Object.freeze([
  action('palette.actions', 'Actions', 'Palette', "!masked && paletteMode != 'actions'", ['Mod+K']),
  action('palette.search', 'Search', 'Palette', "!masked && paletteMode != 'search'", ['Mod+/']),
  action('create.open', 'Quick Create', 'Canvas', outside, ['Alt+N']),
  action('keys.help', 'Show shortcuts', 'Keyboard', outside, ['?']),
  action('result.prev', 'Previous result', 'Palette', results, ['ArrowUp']),
  action('result.next', 'Next result', 'Palette', results, ['ArrowDown']),
  action('result.open', 'Open result', 'Palette', results, ['Enter']),
  action('result.peek', 'Peek', 'Palette', searchResults, ['Shift+Enter']),
  action('result.alongside', 'Open alongside', 'Palette', searchResults, ['Alt+Enter']),
  action('layer.dismiss', 'Dismiss layer', 'Navigation', '', ['Escape'], true),
  action('keys.edit', 'Keyboard shortcuts', 'Keyboard', outside),
  action('keys.debug', 'Key debugger', 'Keyboard', outside),
  action('card.close', 'Close card', 'Canvas', outside + ' && canvas && cardFocused && !peekOpen'),
  action('goal.open', 'Open Goal', 'Workflow', outside),
  action('goal.back', 'Back', 'Workflow', outside + ' && goalGraphOpen && !peekOpen'),
  action('goal.create', 'Create Goal', 'Workflow', outside + ' && online'),
  action('status.open', 'Connection status', 'Workspace', outside),
  action('inspector.open', 'Inspect component', 'Help', outside + ' && !inspectorActive'),
  action('lessons.open', 'Feature list', 'Help', outside + ' && !demoActive'),
  action('query.fill', 'Enter search query', 'Palette', "paletteMode == 'search'", [], true),
  action('create.fill', 'Enter sample text', 'Canvas', '!masked', [], true),
  action('goal.fill', 'Name Goal', 'Workflow', '!masked', [], true),
] as const);
export type CatalogAction = (typeof actionCatalog)[number];
export type ActionId = CatalogAction['id'];
const actions = new Map<string, CatalogAction>(actionCatalog.map((a) => [a.id, a]));
export function lookupAction(id: string) {
  return actions.get(id);
}
