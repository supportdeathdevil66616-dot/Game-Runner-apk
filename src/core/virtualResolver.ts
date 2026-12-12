import { getAppBasePath, withBasePath } from './basePath';
import { normalizeArchivePath } from './mimeTypes';

const OFFLINE_IMPORT_REL_PATHS: Record<string, string> = {
  react: 'vendor/libs/react.mjs',
  'react/jsx-runtime': 'vendor/libs/react-jsx-runtime.mjs',
  'react/jsx-dev-runtime': 'vendor/libs/react-jsx-dev-runtime.mjs',
  'react-dom': 'vendor/libs/react-dom.mjs',
  'react-dom/client': 'vendor/libs/react-dom-client.mjs',
  three: 'vendor/libs/three.mjs',
  'three/addons/controls/OrbitControls.js': 'vendor/libs/three-addons/controls/OrbitControls.js',
  'three/examples/jsm/controls/OrbitControls.js': 'vendor/libs/three-addons/controls/OrbitControls.js',
  'three/examples/jsm/controls/OrbitControls': 'vendor/libs/three-addons/controls/OrbitControls.js',
  'three/addons/controls/OrbitControls': 'vendor/libs/three-addons/controls/OrbitControls.js',
  'three/addons/loaders/GLTFLoader.js': 'vendor/libs/three-addons/loaders/GLTFLoader.js',
  'three/examples/jsm/loaders/GLTFLoader.js': 'vendor/libs/three-addons/loaders/GLTFLoader.js',
  'three/examples/jsm/loaders/GLTFLoader': 'vendor/libs/three-addons/loaders/GLTFLoader.js',
  'three/addons/loaders/GLTFLoader': 'vendor/libs/three-addons/loaders/GLTFLoader.js',
  'lucide-react': 'vendor/libs/lucide-react.mjs',
  'motion/react': 'vendor/libs/motion-react.mjs',
  'framer-motion': 'vendor/libs/motion-react.mjs',
};

export function getOfflineImportMap(basePath = getAppBasePath()): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [spec, relPath] of Object.entries(OFFLINE_IMPORT_REL_PATHS)) {
    result[spec] = withBasePath(relPath, basePath);
  }
  return result;
}

export const OFFLINE_IMPORT_MAP: Record<string, string> = getOfflineImportMap();

const CODE_EXTENSIONS = [
  '',
  '.tsx',
  '.ts',
  '.jsx',
  '.js',
  '.mts',
  '.mjs',
  '.css',
  '.json',
  '/index.tsx',
  '/index.ts',
  '/index.jsx',
  '/index.js',
];

const ASSET_EXT_REGEX =
  /\.(png|jpe?g|webp|gif|svg|ico|glb|gltf|bin|obj|mtl|fbx|ktx2|hdr|exr|mp3|ogg|oga|wav|m4a|aac|mp4|webm|wasm|woff2?|ttf|otf)$/i;

export function isStaticAssetPath(filePath: string): boolean {
  return ASSET_EXT_REGEX.test(filePath);
}

export function resolveVirtualFile(
  files: Map<string, Uint8Array>,
  specifier: string,
  importerPath: string,
  aliases: Record<string, string[]>,
): string | null {
  // Strip Vite query flags like ?url or ?raw
  const cleanSpec = specifier.split('?')[0];

  const candidateBases: string[] = [];

  if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
    const importerDir = importerPath.includes('/')
      ? importerPath.slice(0, importerPath.lastIndexOf('/'))
      : '';
    const joined = importerDir ? `${importerDir}/${cleanSpec}` : cleanSpec;
    candidateBases.push(normalizeArchivePath(joined));
  } else if (cleanSpec.startsWith('/')) {
    candidateBases.push(normalizeArchivePath(cleanSpec));
  } else {
    // Check tsconfig aliases (e.g. '@/*' -> ['./*'] or ['./src/*'])
    for (const [pattern, targets] of Object.entries(aliases)) {
      if (pattern.endsWith('/*')) {
        const prefix = pattern.slice(0, -1); // '@/'
        if (cleanSpec.startsWith(prefix)) {
          const rest = cleanSpec.slice(prefix.length);
          for (const target of targets) {
            const targetPrefix = target.endsWith('/*') ? target.slice(0, -1) : target;
            candidateBases.push(normalizeArchivePath(`${targetPrefix}${rest}`));
          }
        }
      } else if (pattern === cleanSpec) {
        for (const target of targets) {
          candidateBases.push(normalizeArchivePath(target));
        }
      }
    }
  }

  for (const base of candidateBases) {
    for (const ext of CODE_EXTENSIONS) {
      const candidate = `${base}${ext}`;
      if (files.has(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function isOfflineVendorPackage(specifier: string): boolean {
  return Object.prototype.hasOwnProperty.call(OFFLINE_IMPORT_MAP, specifier);
}

export function getPackageRootName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}
