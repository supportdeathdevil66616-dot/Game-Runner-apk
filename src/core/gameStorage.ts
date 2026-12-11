import { Capacitor } from '@capacitor/core';
import { getMimeType, normalizeArchivePath } from './mimeTypes';
import type { OrientationHint, ProjectKind } from './projectAnalyzer';
import type { PreparedGame } from './projectBundler';
import { getLastGameFromNativeDisk, saveGameToNativeDisk } from './nativeGameBridge';

export const GAME_DB_NAME = 'GameRunnerDB';
export const GAME_DB_VERSION = 1;
export const GAMES_STORE = 'games';
export const FILES_STORE = 'files';

export interface StoredGameMeta {
  id: string;
  title: string;
  kind: ProjectKind;
  orientation: OrientationHint;
  importedAt: number;
  fileCount: number;
  totalBytes: number;
  entryPath: string;
}

export interface StoredGameFile {
  key: string;
  gameId: string;
  path: string;
  mimeType: string;
  data: ArrayBuffer;
}

function openGameDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(GAME_DB_NAME, GAME_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(GAMES_STORE)) {
        db.createObjectStore(GAMES_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(FILES_STORE)) {
        const filesStore = db.createObjectStore(FILES_STORE, { keyPath: 'key' });
        filesStore.createIndex('byGameId', 'gameId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Falha ao abrir banco local IndexedDB.'));
  });
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function savePreparedGame(prepared: PreparedGame): Promise<StoredGameMeta> {
  if (Capacitor.isNativePlatform()) {
    return saveGameToNativeDisk(prepared);
  }
  const db = await openGameDb();
  const gameId = `game-${Date.now()}`;
  let totalBytes = 0;

  for (const bytes of prepared.files.values()) {
    totalBytes += bytes.byteLength;
  }

  const meta: StoredGameMeta = {
    id: gameId,
    title: prepared.title,
    kind: prepared.analysis.kind,
    orientation: prepared.analysis.orientation,
    importedAt: Date.now(),
    fileCount: prepared.files.size,
    totalBytes,
    entryPath: 'index.html',
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction([GAMES_STORE, FILES_STORE], 'readwrite');
    const gamesStore = tx.objectStore(GAMES_STORE);
    const filesStore = tx.objectStore(FILES_STORE);

    // Keep only the latest project to avoid unnecessary storage/memory bloat
    gamesStore.clear();
    filesStore.clear();

    gamesStore.put(meta);

    for (const [rawPath, bytes] of prepared.files.entries()) {
      const cleanPath = normalizeArchivePath(rawPath);
      if (!cleanPath) continue;
      const record: StoredGameFile = {
        key: `${gameId}:${cleanPath}`,
        gameId,
        path: cleanPath,
        mimeType: getMimeType(cleanPath),
        data: toExactArrayBuffer(bytes),
      };
      filesStore.put(record);
    }

    tx.oncomplete = () => {
      db.close();
      resolve(meta);
    };
    tx.onerror = () => {
      const err = tx.error ?? new Error('Erro ao salvar projeto no armazenamento local.');
      db.close();
      reject(err);
    };
  });
}

export async function getLastValidGame(): Promise<StoredGameMeta | null> {
  if (Capacitor.isNativePlatform()) {
    return getLastGameFromNativeDisk();
  }
  if (typeof indexedDB === 'undefined') return null;
  const db = await openGameDb();

  return new Promise((resolve) => {
    const tx = db.transaction([GAMES_STORE, FILES_STORE], 'readonly');
    const gamesStore = tx.objectStore(GAMES_STORE);
    const filesStore = tx.objectStore(FILES_STORE);

    const req = gamesStore.getAll();
    req.onsuccess = () => {
      const all = (req.result as StoredGameMeta[]) ?? [];
      if (all.length === 0) {
        db.close();
        resolve(null);
        return;
      }
      all.sort((a, b) => b.importedAt - a.importedAt);
      const latest = all[0];

      // Verify entry index.html actually exists
      const entryReq = filesStore.get(`${latest.id}:${latest.entryPath}`);
      entryReq.onsuccess = () => {
        db.close();
        resolve(entryReq.result ? latest : null);
      };
      entryReq.onerror = () => {
        db.close();
        resolve(null);
      };
    };
    req.onerror = () => {
      db.close();
      resolve(null);
    };
  });
}
