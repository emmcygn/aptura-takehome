// Imports by package name, the same way the apps do.
import '@aptura/ui/styles.css';
import { createRoot } from 'react-dom/client';
import { Gallery } from './gallery.js';

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root element');
createRoot(root).render(<Gallery />);
