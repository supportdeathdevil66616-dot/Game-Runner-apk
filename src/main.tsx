import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

// Register local Service Worker immediately for offline assets & /__game__/* HTTP serving
registerSW({
  immediate: true,
});

createRoot(document.getElementById('root')!).render(<App />);
