import { registerPlugin } from '@capacitor/core';
import { normalizeArchivePath } from './mimeTypes';
import type { StoredGameMeta } from './gameStorage';
import type { PreparedGame } from './projectBundler';

interface GameFilesPluginInterface {
  clearGames(): Promise<void>;
  writeFileChunk(options: {
    gameId: string;
    path: string;
    base64: string;
    append: boolean;
  }): Promise<void>;
  saveMeta(options: { metaJson: string }): Promise<void>;
  getMeta(): Promise<{ metaJson: string | null }>;
}

const GameFiles = registerPlugin<GameFilesPluginInterface>('GameFiles');

const CHUNK_SIZE = 384 * 1024; // 384KB raw -> ~512KB base64

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export async function saveGameToNativeDisk(prepared: PreparedGame): Promise<StoredGameMeta> {
  const gameId = `game-${Date.now()}`;
  let totalBytes = 0;

  await GameFiles.clearGames();

  for (const [rawPath, bytes] of prepared.files.entries()) {
    const cleanPath = normalizeArchivePath(rawPath);
    if (!cleanPath) continue;
    totalBytes += bytes.byteLength;

    if (bytes.byteLength === 0) {
      await GameFiles.writeFileChunk({
        gameId,
        path: cleanPath,
        base64: '',
        append: false,
      });
      continue;
    }

    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
      const end = Math.min(offset + CHUNK_SIZE, bytes.byteLength);
      const chunk = bytes.subarray(offset, end);
      await GameFiles.writeFileChunk({
        gameId,
        path: cleanPath,
        base64: uint8ToBase64(chunk),
        append: offset > 0,
      });
    }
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

  await GameFiles.saveMeta({ metaJson: JSON.stringify(meta) });
  return meta;
}

export async function getLastGameFromNativeDisk(): Promise<StoredGameMeta | null> {
  try {
    const { metaJson } = await GameFiles.getMeta();
    if (!metaJson) return null;
    const parsed = JSON.parse(metaJson) as StoredGameMeta;
    return parsed && parsed.id ? parsed : null;
  } catch {
    return null;
  }
}
