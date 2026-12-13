import { BoundInput } from './BoundInput';
import type { AppProps } from './registry';

export default function Outline(props: AppProps) {
  return <BoundInput {...props} input="outline">{text =>
    <ol>{text.split('\n').map((line, i) => line.trim() && <li key={i}
      style={{ marginInlineStart: Math.min(6, line.search(/\S/)) + 'ch' }}>{line.trim()}</li>)}</ol>
  }</BoundInput>;
}
