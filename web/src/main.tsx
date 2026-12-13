import { createRoot } from 'react-dom/client';
import App from './App';
import 'prosemirror-view/style/prosemirror.css';
import './styles.css';

createRoot(document.getElementById('root')!).render(<App />);

if (
  import.meta.env.PROD &&
  'serviceWorker' in navigator &&
  ['sync', 'text', 'canvas', 'views'].some((key) => new URLSearchParams(location.search).get(key) === '1')
) {
  void navigator.serviceWorker.register('/graph-shell.js');
}
