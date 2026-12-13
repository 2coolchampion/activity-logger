import type { AuthorizedCanvasItem } from '@activity-logger/core/layout';
import type { HybridStore } from './hybrid-store';
import { LocalEditor, FrameCounter } from './LocalEditor';
import { BacklinksSection } from './DeletionImpactDialog';

export interface HybridControls {
  store: HybridStore;
  open: (id: string) => void;
  copy: (id: string) => void;
  retire: (id: string) => void;
}

export function Attachments({ store, open, copy, id, collapsed }: HybridControls & { id: string; collapsed?: boolean }) {
  const links = store.attachments(id);
  if (!links.length && !store.invalidated(id)) return null;
  return <div className={collapsed ? 'collapsed-links' : 'attachments'}>
    {store.invalidated(id) && <small data-invalidated="true">Source retired</small>}
    {links.map(link => {
      const item = store.visible(link.target)!;
      return <div key={link.id} data-transclusion={!link.local} data-local-copy={!!link.local}>
        <button data-copy-entity={item.entityId} onMouseDown={e => e.preventDefault()}
          onClick={() => open(item.entityId)}>{link.local ? 'Copy' : '↗'} {item.body || item.title}</button>
        {!collapsed && !store.masked && <>
          <button onMouseDown={e => e.preventDefault()} onClick={() => open(item.entityId)}>
            {link.local ? 'Edit local copy' : 'Edit canonical source'}</button>
          {!link.local && <button onClick={() => store.fork(link.id)}>Fork locally</button>}
          <button onClick={() => copy(item.entityId)}>Copy Entity</button>
          <button onClick={() => store.remove(link.id)}>Remove</button>
        </>}
      </div>;
    })}
  </div>;
}

export function HybridContent({ item, center = false, ...controls }: HybridControls & {
  item: AuthorizedCanvasItem; center?: boolean;
}) {
  const { store, open, copy, retire } = controls;
  const id = item.entityId;
  const owner = store.anchors.get(id)?.owner;
  const pin = store.attachments(id).filter(l => l.input === 'pin').at(-1);
  return <>
    {item.kind === 'mini-app' ? <FrameCounter key={String(store.masked)} pinned={pin && store.visible(pin.target)?.body} />
      : store.masked ? <div className="protected">{item.body}</div>
      : <LocalEditor draft={store.drafts.get(id)!} center={center}
        widgets={store.attachments(id).flatMap(link => link.offset === undefined ? [] : [{
          id: link.id, offset: link.offset, open: () => open(link.target),
          label: (link.local ? 'Copy · ' : '↗ ') + store.visible(link.target)!.body,
        }])}
        onPromote={owner ? undefined : range => store.promote(id, range)} />}
    <div className="hybrid-controls">
      {store.owned(id).map(key => <div key={key} data-owned-span={key}>
        <button data-copy-entity={key} onMouseDown={e => e.preventDefault()}
          onClick={() => open(key)}>§ {store.visible(key)?.body}</button>
        {!store.masked && <button onClick={() => copy(key)}>Copy Span</button>}
      </div>)}
      <Attachments {...controls} id={id} />
      <BacklinksSection store={store} open={open} id={id} />
      <div className="actions">
        <button onMouseDown={e => e.preventDefault()} onClick={() => open(id)}>Peek</button>
        {owner && store.visible(owner) && <button onClick={() => open(owner)}>Peek owner</button>}
        {!store.masked && <button onClick={() => copy(id)}>Copy Entity</button>}
        {center && !owner && <button disabled={store.masked} onClick={() => retire(id)}>Retire Container</button>}
      </div>
    </div>
  </>;
}
