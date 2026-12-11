import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

if (Capacitor.isNativePlatform()) {
  // Native Android APK serves /__game__/* directly via LocalGameAssetHandler in BridgeWebViewClient.
  // Unregister any old Service Worker so it never intercepts or conflicts with Capacitor's local server.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister())))
      .catch(() => {});
  }
} else {
  // Web / PWA mode uses Service Worker for offline caching & /__game__/* serving
  registerSW({
    immediate: true,
  });
}

createRoot(document.getElementById('root')!).render(<App />);
