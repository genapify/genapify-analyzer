import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/source-serif-4/400.css';
import '@fontsource/source-serif-4/600.css';
import '@glideapps/glide-data-grid/dist/index.css';
import './styles/tokens.css';
import './styles/app.css';

import App from './App';
import { applyPrefs, loadPrefs } from './lib/theme';

applyPrefs(loadPrefs());

// Dev only: a scripted walk through the app. Start with VITE_ANALYZER_PROBE=1 and read the "[ui]" lines.
if (import.meta.env.DEV && import.meta.env.VITE_ANALYZER_PROBE) {
  void import('./dev/probe');
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
