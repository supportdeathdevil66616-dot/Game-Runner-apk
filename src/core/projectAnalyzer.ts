import { normalizeArchivePath } from './mimeTypes';

export type ProjectKind = 'prebuilt-dist' | 'static-html' | 'source-build' | 'unsupported';
export type OrientationHint = 'any' | 'landscape' | 'portrait';

export interface ProjectAnalysis {
  kind: ProjectKind;
  title: string;
  entryHtmlPath: string;
  rootPrefix: string;
  orientation: OrientationHint;
  entryScripts: string[];
  aliases: Record<string, string[]>;
  dependencies: string[];
  dependencyVersions?: Record<string, string>;
  unsupportedReason?: string;
}

const decoder = new TextDecoder('utf-8');

function readText(files: Map<string, Uint8Array>, filePath: string): string | null {
  const bytes = files.get(filePath);
  if (!bytes) return null;
  return decoder.decode(bytes);
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
}

function parsePackageJson(raw: string | null): {
  name?: string;
  dependencies: string[];
  dependencyVersions: Record<string, string>;
  scripts: Record<string, string>;
} {
  if (!raw) return { dependencies: [], dependencyVersions: {}, scripts: {} };
  try {
    const parsed = JSON.parse(raw) as {
      name?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    const dependencyVersions: Record<string, string> = {
      ...(parsed.devDependencies ?? {}),
      ...(parsed.dependencies ?? {}),
    };
    return {
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      dependencies: parsed.dependencies ? Object.keys(parsed.dependencies) : [],
      dependencyVersions,
      scripts: parsed.scripts ?? {},
    };
  } catch {
    return { dependencies: [], dependencyVersions: {}, scripts: {} };
  }
}

function parseTsconfigAliases(raw: string | null): Record<string, string[]> {
  if (!raw) return { '@/*': ['./*'] };
  try {
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    const paths = parsed.compilerOptions?.paths;
    if (paths && typeof paths === 'object') {
      return paths;
    }
  } catch {
    // Ignore malformed tsconfig and use default AI Studio alias
  }
  return { '@/*': ['./*'] };
}

function extractHtmlTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const cleaned = match[1].trim();
  return cleaned.length > 0 ? cleaned : null;
}

interface ScriptTagInfo {
  src: string;
  isModule: boolean;
}

function extractScriptInfos(html: string): ScriptTagInfo[] {
  const infos: ScriptTagInfo[] = [];
  const tagRegex = /<script\b([^>]*)>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(html)) !== null) {
    const attrs = tagMatch[1];
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!srcMatch) continue;
    const src = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim();
    if (!src || /^https?:\/\//i.test(src) || src.startsWith('//')) {
      continue;
    }
    const isModule = /\btype\s*=\s*(?:"module"|'module'|module)\b/i.test(attrs);
    infos.push({ src, isModule });
  }
  return infos;
}

function extractScriptSrcs(html: string): string[] {
  return extractScriptInfos(html).map((info) => info.src);
}

function hasInlineSourceModuleImports(html: string): boolean {
  const regex = /<script\b[^>]*type\s*=\s*(?:"module"|'module'|module)[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const body = match[1];
    if (/from\s+['"][^'"]+\.(?:tsx?|jsx)['"]/.test(body)) {
      return true;
    }
  }
  return false;
}

function detectOrientation(
  files: Map<string, Uint8Array>,
  html: string,
  rootPrefix: string,
): OrientationHint {
  const manifestCandidates = [
    `${rootPrefix}manifest.json`,
    `${rootPrefix}manifest.webmanifest`,
    'public/manifest.json',
  ];
  for (const candidate of manifestCandidates) {
    const text = readText(files, candidate);
    if (text) {
      try {
        const m = JSON.parse(text) as { orientation?: string };
        if (typeof m.orientation === 'string') {
          if (m.orientation.includes('landscape')) return 'landscape';
          if (m.orientation.includes('portrait')) return 'portrait';
        }
      } catch {
        // ignore invalid manifest
      }
    }
  }

  const metaMatch = html.match(/<meta[^>]*name=["']screen-orientation["'][^>]*content=["']([^"']+)["']/i);
  if (metaMatch) {
    const val = metaMatch[1].toLowerCase();
    if (val.includes('landscape')) return 'landscape';
    if (val.includes('portrait')) return 'portrait';
  }
  return 'any';
}

function detectServerApiDependency(
  files: Map<string, Uint8Array>,
  scripts: Record<string, string>,
): boolean {
  const hasServerEntry =
    files.has('server.ts') ||
    files.has('server.js') ||
    files.has('server/index.ts') ||
    files.has('server/index.js') ||
    Object.values(scripts).some((s) => /\bserver\.(ts|js)\b/.test(s));

  if (!hasServerEntry) return false;

  for (const [filePath, bytes] of files.entries()) {
    if (!/\.(tsx?|jsx?|mjs|html)$/i.test(filePath)) continue;
    if (filePath.startsWith('server')) continue;
    const content = decoder.decode(bytes);
    if (/fetch\s*\(\s*['"`]\/api\//.test(content)) {
      return true;
    }
  }
  return false;
}

function sanitizeZipTitle(zipFileName: string): string {
  return zipFileName.replace(/\.zip$/i, '').replace(/[-_]+/g, ' ').trim() || 'Projeto Web';
}

export function analyzeProjectFiles(
  files: Map<string, Uint8Array>,
  zipFileName: string,
): ProjectAnalysis {
  const pkg = parsePackageJson(readText(files, 'package.json'));
  const aliases = parseTsconfigAliases(readText(files, 'tsconfig.json'));
  const fallbackTitle = pkg.name && pkg.name !== 'react-example'
    ? pkg.name
    : sanitizeZipTitle(zipFileName);

  // 1. Prefer prebuilt dist/index.html if present, already compiled, and its scripts exist in dist/
  const distHtml = readText(files, 'dist/index.html');
  if (distHtml) {
    const distScripts = extractScriptSrcs(distHtml);
    const needsTsCompile = distScripts.some((s) => /\.(tsx?|jsx|mts)$/i.test(s));
    const normalizedDistScripts = distScripts.map((s) => normalizeArchivePath(`dist/${s}`));
    const hasDistAssets =
      normalizedDistScripts.length === 0 || normalizedDistScripts.some((s) => files.has(s));
    if (!needsTsCompile && hasDistAssets) {
      const title = extractHtmlTitle(distHtml) ?? fallbackTitle;
      return {
        kind: 'prebuilt-dist',
        title,
        entryHtmlPath: 'dist/index.html',
        rootPrefix: 'dist/',
        orientation: detectOrientation(files, distHtml, 'dist/'),
        entryScripts: normalizedDistScripts,
        aliases,
        dependencies: pkg.dependencies,
      };
    }
  }

  // 2. Check root index.html
  const rootHtml = readText(files, 'index.html');
  if (!rootHtml) {
    return {
      kind: 'unsupported',
      title: fallbackTitle,
      entryHtmlPath: '',
      rootPrefix: '',
      orientation: 'any',
      entryScripts: [],
      aliases,
      dependencies: pkg.dependencies,
      unsupportedReason:
        'O arquivo ZIP não contém um index.html na raiz nem uma pasta dist/index.html compilada.',
    };
  }

  const title = extractHtmlTitle(rootHtml) ?? fallbackTitle;
  const orientation = detectOrientation(files, rootHtml, '');

  // 3. Reject projects that actively require a local Node/Express backend for /api/* routes
  if (detectServerApiDependency(files, pkg.scripts)) {
    return {
      kind: 'unsupported',
      title,
      entryHtmlPath: 'index.html',
      rootPrefix: '',
      orientation,
      entryScripts: [],
      aliases,
      dependencies: pkg.dependencies,
      unsupportedReason:
        'Este projeto depende de um servidor backend Node.js/Express (server.ts com rotas /api/) que não pode ser executado offline no dispositivo.',
    };
  }

  const scriptInfos = extractScriptInfos(rootHtml);
  const sourceEntryScripts = scriptInfos
    .filter((info) => /\.(tsx?|jsx|mts)$/i.test(info.src))
    .map((info) => normalizeArchivePath(info.src));

  const missingEntry = sourceEntryScripts.find((entry) => !files.has(entry));
  if (missingEntry) {
    return {
      kind: 'unsupported',
      title,
      entryHtmlPath: 'index.html',
      rootPrefix: '',
      orientation,
      entryScripts: sourceEntryScripts,
      aliases,
      dependencies: pkg.dependencies,
      unsupportedReason: `O arquivo de entrada "${missingEntry}" referenciado no index.html não foi encontrado no ZIP.`,
    };
  }

  if (sourceEntryScripts.length > 0 || hasInlineSourceModuleImports(rootHtml)) {
    return {
      kind: 'source-build',
      title,
      entryHtmlPath: 'index.html',
      rootPrefix: '',
      orientation,
      entryScripts: sourceEntryScripts,
      aliases,
      dependencies: pkg.dependencies,
      dependencyVersions: pkg.dependencyVersions,
    };
  }

  // Only inspect <script type="module"> files for bare npm imports without an importmap
  const hasImportMap = /<script[^>]*type=["']importmap["'][^>]*>/i.test(rootHtml);
  const moduleScriptSrcs = scriptInfos
    .filter((info) => info.isModule)
    .map((info) => normalizeArchivePath(info.src));
  if (!hasImportMap && moduleScriptSrcs.length > 0) {
    for (const normalized of moduleScriptSrcs) {
      const jsCode = readText(files, normalized);
      if (jsCode && /^\s*(?:import|export)\s+[^'"]*from\s+['"][^./'"][^'"]*['"]/m.test(jsCode)) {
        return {
          kind: 'source-build',
          title,
          entryHtmlPath: 'index.html',
          rootPrefix: '',
          orientation,
          entryScripts: moduleScriptSrcs,
          aliases,
          dependencies: pkg.dependencies,
          dependencyVersions: pkg.dependencyVersions,
        };
      }
    }
  }

  return {
    kind: 'static-html',
    title,
    entryHtmlPath: 'index.html',
    rootPrefix: '',
    orientation,
    entryScripts: scriptInfos.map((info) => normalizeArchivePath(info.src)),
    aliases,
    dependencies: pkg.dependencies,
    dependencyVersions: pkg.dependencyVersions,
  };
}
