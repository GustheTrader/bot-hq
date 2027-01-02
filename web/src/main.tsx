import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/tokens.css';
import './styles/palettes.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/chat.css';
import './styles/cards.css';
import './styles/details.css';
import './styles/modals.css';
import './styles/viewer.css';
import './styles/voice.css';
import './styles/teams.css';
import './styles/revopt.css';
import './styles/hq.css';
import './styles/work.css';
import './styles/gnoesis.css';
import './styles/gnoesis-org.css';
import './styles/gtm.css';
import './styles/spaces.css';
import './styles/grok-central.css';
import './styles/jobs.css';
import './styles/opensky.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
