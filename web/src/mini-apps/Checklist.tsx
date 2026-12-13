import { BoundInput } from './BoundInput';
import type { AppProps } from './registry';

export default function Checklist(props: AppProps) {
  return <BoundInput {...props} input="checklist">{(text, edit) => {
    const rows = text.split('\n');
    return rows.map((row, index) => row.trim() && <label key={index}>
      <input type="checkbox" disabled={props.store.masked} checked={row.startsWith('[x] ')}
        onChange={event => {
          rows[index] = event.target.checked ? '[x] ' + row : row.slice(4);
          edit(rows.join('\n'));
        }} />
      {row.replace(/^\[x\] /, '')}
    </label>);
  }}</BoundInput>;
}
