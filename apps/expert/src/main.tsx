import '@aptura/ui/styles.css';
import './session.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, createAppRouter } from './router';

const container = document.getElementById('root');
if (!container) throw new Error('App root is missing');
const router = createAppRouter();

createRoot(container, { onCaughtError: () => undefined }).render(
  <StrictMode>
    <App router={router} />
  </StrictMode>,
);
