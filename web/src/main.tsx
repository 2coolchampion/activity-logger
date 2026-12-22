import { HotkeysProvider } from '@tanstack/react-hotkeys';
import './theme';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(<HotkeysProvider><App /></HotkeysProvider>);
