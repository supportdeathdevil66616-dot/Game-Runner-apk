/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';
import { getAppBasePath, withBasePath } from './core/basePath';
import { getMimeType, normalizeArchivePath } from './core/mimeTypes';

declare let self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

const GAME_DB_NAME = 'GameRunnerDB';
const GAME_DB_VERSION = 1;
const FILES_STORE = 'files';

interface StoredRecord {
  key: string;
  gameId: string;
  path: string;
  mimeType: string;
  data: ArrayBuffer;
}

self.addEventListener('install', () => {
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Helper to fetch a file record from IndexedDB inside the Service Worker
let cachedDbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!cachedDbPromise) {
    cachedDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(GAME_DB_NAME, GAME_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('games')) {
          db.createObjectStore('games', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(FILES_STORE)) {
          const store = db.createObjectStore(FILES_STORE, { keyPath: 'key' });
          store.createIndex('byGameId', 'gameId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        cachedDbPromise = null;
        reject(req.error ?? new Error('IndexedDB unavailable in SW'));
      };
    });
  }
  return cachedDbPromise;
}

async function readGameFile(gameId: string, relPath: string): Promise<StoredRecord | null> {
  const db = await openDb();
  const normalized = normalizeArchivePath(relPath || 'index.html') || 'index.html';
  return new Promise((resolve) => {
    const tx = db.transaction(FILES_STORE, 'readonly');
    const store = tx.objectStore(FILES_STORE);
    const req = store.get(`${gameId}:${normalized}`);
    req.onsuccess = () => {
      if (req.result) {
        resolve(req.result as StoredRecord);
        return;
      }
      // Directory index fallback
      const dirReq = store.get(`${gameId}:${normalized}/index.html`);
      dirReq.onsuccess = () => resolve((dirReq.result as StoredRecord | undefined) ?? null);
      dirReq.onerror = () => resolve(null);
    };
    req.onerror = () => resolve(null);
  });
}

function buildFileResponse(record: StoredRecord, request: Request): Response {
  const mimeType = record.mimeType || getMimeType(record.path);
  const buffer = record.data;
  const totalLength = buffer.byteLength;
  const rangeHeader = request.headers.get('Range');

  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
    const start = startStr ? Number.parseInt(startStr, 10) : 0;
    const end = endStr ? Math.min(Number.parseInt(endStr, 10), totalLength - 1) : totalLength - 1;

    if (!Number.isNaN(start) && !Number.isNaN(end) && start <= end && start < totalLength) {
      const sliced = buffer.slice(start, end + 1);
      return new Response(sliced, {
        status: 206,
        statusText: 'Partial Content',
        headers: {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${start}-${end}/${totalLength}`,
          'Content-Length': String(sliced.byteLength),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    }
  }

  return new Response(buffer, {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Content-Length': String(totalLength),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleGameRequest(gameId: string, relPath: string, request: Request): Promise<Response> {
  const cleanRel = decodeURIComponent(relPath).replace(/^\/+/, '');
  const record = await readGameFile(gameId, cleanRel || 'index.html');
  if (!record) {
    return new Response(`File not found: ${cleanRel}`, {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return buildFileResponse(record, request);
}

// Intercept local game HTTP routes BEFORE Workbox precache router
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  const basePath = getAppBasePath();
  const gamePrefix = withBasePath('__game__/', basePath);
  const vendorPrefix = withBasePath('vendor/', basePath);
  const assetsPrefix = withBasePath('assets/', basePath);
  const swPath = withBasePath('sw.js', basePath);
  const manifestPath = withBasePath('manifest.webmanifest', basePath);

  if (url.pathname === `${gamePrefix}ping`) {
    event.respondWith(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      }),
    );
    return;
  }

  if (url.pathname.startsWith(gamePrefix)) {
    const rest = url.pathname.slice(gamePrefix.length);
    const slashIdx = rest.indexOf('/');
    const gameId = decodeURIComponent(slashIdx === -1 ? rest : rest.slice(0, slashIdx));
    const relPath = slashIdx === -1 ? 'index.html' : rest.slice(slashIdx + 1);

    event.respondWith(handleGameRequest(gameId, relPath, event.request));
    return;
  }

  // Referrer-aware fallback for root-relative fetches from inside a running game iframe
  if (
    event.request.referrer &&
    !url.pathname.startsWith(vendorPrefix) &&
    !url.pathname.startsWith('/vendor/') &&
    !url.pathname.startsWith(assetsPrefix) &&
    url.pathname !== swPath &&
    url.pathname !== manifestPath
  ) {
    try {
      const refUrl = new URL(event.request.referrer);
      if (refUrl.pathname.startsWith(gamePrefix)) {
        const refRest = refUrl.pathname.slice(gamePrefix.length);
        const refSlash = refRest.indexOf('/');
        if (refSlash > 0) {
          const gameId = decodeURIComponent(refRest.slice(0, refSlash));
          const strippedPath = url.pathname.startsWith(basePath)
            ? url.pathname.slice(basePath.length)
            : url.pathname.slice(1);
          const relPath = decodeURIComponent(strippedPath);
          event.respondWith(
            readGameFile(gameId, relPath).then((record) => {
              if (record) {
                return buildFileResponse(record, event.request);
              }
              return fetch(event.request);
            }),
          );
          return;
        }
      }
    } catch {
      // ignore invalid referrer
    }
  }
});

// Precache Game Runner shell + offline /vendor/* runtimes
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST ?? []);
