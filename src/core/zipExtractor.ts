import { unzip } from 'fflate';
import { normalizeArchivePath } from './mimeTypes';

const IGNORED_SEGMENTS = new Set(['__MACOSX', '.git', '.DS_Store', 'Thumbs.db']);

function shouldIgnoreEntry(normalizedPath: string): boolean {
  if (!normalizedPath) return true;
  const parts = normalizedPath.split('/');
  return parts.some((part) => IGNORED_SEGMENTS.has(part));
}

export function stripCommonRootDirectory(
  entries: Map<string, Uint8Array>,
): Map<string, Uint8Array> {
  const paths = Array.from(entries.keys());
  if (paths.length === 0) return entries;

  const firstSlash = paths[0].indexOf('/');
  if (firstSlash === -1) return entries;

  const candidatePrefix = paths[0].slice(0, firstSlash + 1);
  // Only strip if ALL entries reside under the same single root folder and there is no root index.html
  const allSharePrefix = paths.every((p) => p.startsWith(candidatePrefix));
  if (!allSharePrefix) return entries;

  const stripped = new Map<string, Uint8Array>();
  for (const [key, value] of entries.entries()) {
    const nextKey = key.slice(candidatePrefix.length);
    if (nextKey) {
      stripped.set(nextKey, value);
    }
  }
  return stripped;
}

export function extractZipBuffer(buffer: Uint8Array): Promise<Map<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    if (!buffer || buffer.byteLength === 0) {
      reject(new Error('O arquivo ZIP selecionado está vazio.'));
      return;
    }

    unzip(buffer, (err, rawEntries) => {
      if (err) {
        reject(new Error('Não foi possível abrir o arquivo ZIP. Verifique se o arquivo não está corrompido.'));
        return;
      }

      const files = new Map<string, Uint8Array>();
      for (const [rawName, data] of Object.entries(rawEntries)) {
        // Directory entries end with '/' and have zero length
        if (rawName.endsWith('/')) continue;
        const cleanPath = normalizeArchivePath(rawName);
        if (shouldIgnoreEntry(cleanPath)) continue;
        files.set(cleanPath, data);
      }

      if (files.size === 0) {
        reject(new Error('O arquivo ZIP não contém arquivos válidos de projeto.'));
        return;
      }

      resolve(stripCommonRootDirectory(files));
    });
  });
}
