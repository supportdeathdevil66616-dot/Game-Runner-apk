import { Capacitor } from '@capacitor/core';
import { withBasePath } from './basePath';

export async function ensureLocalGameServerReady(): Promise<void> {
  const isNative = Capacitor.isNativePlatform();

  if (!isNative) {
    if (!('serviceWorker' in navigator)) {
      throw new Error('Service Worker não suportado neste ambiente para servir arquivos locais.');
    }

    const reg = await navigator.serviceWorker.ready;
    if (reg.active && !navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1200);
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  // Verify local server responds with real JSON (not Capacitor SPA index.html fallback)
  const pingUrl = withBasePath('__game__/ping');
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(pingUrl, { cache: 'no-store' });
      const contentType = res.headers.get('content-type') ?? '';
      if (res.ok && contentType.includes('application/json')) {
        const data = (await res.json()) as { ok?: boolean };
        if (data?.ok === true) {
          return;
        }
      }
    } catch {
      // retry shortly
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  throw new Error('O servidor HTTP local interno não respondeu. Recarregue o aplicativo e tente novamente.');
}

export function getGameLaunchUrl(gameId: string, entryPath = 'index.html'): string {
  const cleanEntry = entryPath.replace(/^\/+/, '');
  return withBasePath(`__game__/${encodeURIComponent(gameId)}/${cleanEntry}`);
}
