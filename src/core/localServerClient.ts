export async function ensureLocalGameServerReady(): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    throw new Error('Service Worker não suportado neste ambiente para servir arquivos locais.');
  }

  // Wait for active registration
  const reg = await navigator.serviceWorker.ready;
  if (reg.active && !navigator.serviceWorker.controller) {
    // Wait briefly for clients.claim() or prompt claim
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

  // Verify local server responds to ping
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch('/__game__/ping', { cache: 'no-store' });
      if (res.ok) {
        return;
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
  return `/__game__/${encodeURIComponent(gameId)}/${cleanEntry}`;
}
