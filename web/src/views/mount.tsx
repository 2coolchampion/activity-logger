import { createRoot } from 'react-dom/client';
import { readPrivacy } from '../canvas/privacy';
import { ViewPreviewPanel } from './ViewPreviewPanel';

const privacy = readPrivacy();
createRoot(document.getElementById('views')!).render(
  <ViewPreviewPanel masked={privacy.streamer || privacy.narrow} />,
);
