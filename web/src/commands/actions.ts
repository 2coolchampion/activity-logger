export type Action = {
  id: string;
  label: string;
  group: string;
  aliases?: string[];
  defaultKeys: string[];
  checked?: boolean;
  hint?: string;
  when: () => boolean;
  canRun: () => boolean;
  run: () => void;
};

export function actionRegistry() {
  const entries = new Map<string, Action>();
  const eligible = (action: Action) => action.when() && action.canRun();
  return {
    registerAction(action: Action) {
      if (entries.has(action.id)) throw Error('Duplicate command');
      entries.set(action.id, action);
      return () => { if (entries.get(action.id) === action) entries.delete(action.id); };
    },
    match(query: string) {
      const term = query.trim().toLowerCase();
      return [...entries.values()].filter(action => eligible(action) &&
        [action.group + ' ' + action.label, ...action.aliases ?? []].some(name => name.toLowerCase().includes(term)));
    },
    dispatch(id: string) {
      const action = entries.get(id);
      if (!action || !eligible(action)) return false;
      action.run();
      return true;
    },
  };
}

export function splitAction(run: () => void, available: boolean): Action {
  return {
    id: 'alongside', label: 'Open a note side-by-side', group: 'Canvas',
    aliases: ['split', 'alongside', 'two'], run, defaultKeys: [],
    when: () => available, canRun: () => available,
  };
}
