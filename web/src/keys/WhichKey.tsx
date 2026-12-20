import { formatShortcut } from './shortcut';
import { CardClose } from '../canvas/CardClose';
import { componentRef } from '../learn/registry';
import { availableBindings, lookupAction, type KeyOptions } from '@activity-logger/core/workspace';

export function Keycaps({ keys }: { keys: string[] }) {
  return <span className="keycaps">{keys.map((key, index) =>
    <kbd key={index}>{formatShortcut(key)}</kbd>)}</span>;
}

export function WhichKey({ options, hide }: { options: KeyOptions; hide: () => void }) {
  const groups = Map.groupBy(availableBindings(options), row => lookupAction(row.action)!.category);
  return <aside ref={componentRef('keys.help', options.prefix ? 'prefix' : 'open')} className="which-key squircle-xl" aria-label="Keybinding Help">
    <CardClose panel title="keybinding help" close={hide} />
    <header><h3>{options.prefix ? <>Continue <kbd>{formatShortcut(options.prefix.stroke)}</kbd></> : 'Keybinding Help'}</h3></header>
    <div>{Array.from(groups, ([category, rows]) => <section key={category}>
      <small>{category}</small>
      {rows.map(row => <div key={row.id}><span>{lookupAction(row.action)!.label}</span>
        <Keycaps keys={row.keys.slice(options.prefix ? 1 : 0)} /></div>)}
    </section>)}</div>
    {!groups.size && <small>No shortcuts available here.</small>}
  </aside>;
}
