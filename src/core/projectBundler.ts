import { Capacitor } from '@capacitor/core';
import * as esbuild from 'esbuild-wasm';
import { getMimeType, normalizeArchivePath } from './mimeTypes';
import type { ProjectAnalysis } from './projectAnalyzer';
import { transformEntryHtml } from './htmlTransform';
import {
  OFFLINE_IMPORT_MAP,
  isOfflineVendorPackage,
  isStaticAssetPath,
  resolveVirtualFile,
} from './virtualResolver';

export interface PreparedGame {
  title: string;
  analysis: ProjectAnalysis;
  files: Map<string, Uint8Array>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

let esbuildInitPromise: Promise<void> | null = null;

async function ensureEsbuildReady(): Promise<void> {
  if (!esbuildInitPromise) {
    esbuildInitPromise = (async () => {
      const wasmAbsUrl = new URL('/vendor/esbuild.wasm', window.location.origin).href;
      if (Capacitor.isNativePlatform()) {
        const res = await fetch(wasmAbsUrl);
        if (!res.ok) {
          throw new Error('Falha ao carregar compilador WebAssembly local.');
        }
        const bytes = await res.arrayBuffer();
        const wasmModule = await WebAssembly.compile(bytes);
        await esbuild.initialize({
          wasmModule,
          worker: false,
        });
        return;
      }

      try {
        await esbuild.initialize({
          wasmURL: wasmAbsUrl,
          worker: true,
        });
      } catch {
        const res = await fetch(wasmAbsUrl);
        const bytes = await res.arrayBuffer();
        const wasmModule = await WebAssembly.compile(bytes);
        await esbuild.initialize({
          wasmModule,
          worker: false,
        });
      }
    })().catch((err) => {
      esbuildInitPromise = null;
      throw err;
    });
  }
  await esbuildInitPromise;
}

function getEsbuildLoader(filePath: string): esbuild.Loader {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts') || lower.endsWith('.mts')) return 'ts';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.css')) return 'css';
  return 'js';
}

function sanitizeVendorFilename(specifier: string): string {
  return specifier.replace(/[^a-zA-Z0-9._-]/g, '_') + '.mjs';
}

async function fetchExternalPackageToCache(
  specifier: string,
  extraFiles: Map<string, Uint8Array>,
  dynamicImportMap: Record<string, string>,
): Promise<string> {
  if (dynamicImportMap[specifier]) {
    return dynamicImportMap[specifier];
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error(
      `O pacote "${specifier}" não está incluído no ZIP nem no cache offline do Game Runner. Conecte-se à internet na primeira importação ou exporte o projeto compilado (dist/).`,
    );
  }

  const esmUrl = `https://esm.sh/${specifier}?bundle&external=react,react-dom,three`;
  let response: Response;
  try {
    response = await fetch(esmUrl);
  } catch {
    throw new Error(
      `Não foi possível baixar a dependência "${specifier}" para preparação offline.`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Dependência "${specifier}" não encontrada para preparação automática (HTTP ${response.status}).`,
    );
  }

  const code = await response.text();
  const relPath = `__vendor_cache__/${sanitizeVendorFilename(specifier)}`;
  extraFiles.set(relPath, encoder.encode(code));
  const localUrl = `./${relPath}`;
  dynamicImportMap[specifier] = localUrl;
  return localUrl;
}

function resolveNodeModulesInZip(
  files: Map<string, Uint8Array>,
  specifier: string,
): string | null {
  const base = normalizeArchivePath(`node_modules/${specifier}`);
  const pkgJsonPath = `${base}/package.json`;
  const pkgBytes = files.get(pkgJsonPath);
  if (pkgBytes) {
    try {
      const pkg = JSON.parse(decoder.decode(pkgBytes)) as {
        module?: string;
        main?: string;
        exports?: unknown;
      };
      const entry = pkg.module ?? pkg.main;
      if (typeof entry === 'string') {
        const resolved = normalizeArchivePath(`${base}/${entry}`);
        if (files.has(resolved)) return resolved;
      }
    } catch {
      // ignore
    }
  }
  for (const suffix of ['', '.mjs', '.js', '/index.mjs', '/index.js']) {
    const candidate = `${base}${suffix}`;
    if (files.has(candidate)) return candidate;
  }
  return null;
}

function processTailwindCssContent(rawCss: string): {
  usesTailwind: boolean;
  tailwindCss: string;
  plainCss: string;
} {
  const hasTailwindImport =
    /@import\s+["']tailwindcss["']\s*;?/.test(rawCss) || /@tailwind\s+/.test(rawCss);
  if (!hasTailwindImport) {
    return { usesTailwind: false, tailwindCss: '', plainCss: rawCss };
  }
  const stripped = rawCss
    .replace(/@import\s+["']tailwindcss["']\s*;?/g, '')
    .replace(/@tailwind\s+(?:base|components|utilities)\s*;?/g, '')
    .trim();
  return {
    usesTailwind: true,
    tailwindCss: stripped,
    plainCss: '',
  };
}

export async function prepareGameProject(
  rawFiles: Map<string, Uint8Array>,
  analysis: ProjectAnalysis,
  onProgress?: (message: string) => void,
): Promise<PreparedGame> {
  if (analysis.kind === 'unsupported') {
    throw new Error(analysis.unsupportedReason ?? 'Projeto não suportado pelo Game Runner.');
  }

  // 1. Prebuilt dist/ folder: extract only dist/ contents to root
  if (analysis.kind === 'prebuilt-dist') {
    onProgress?.('Preparando pacote compilado (dist/)...');
    const output = new Map<string, Uint8Array>();
    for (const [pathKey, bytes] of rawFiles.entries()) {
      if (!pathKey.startsWith('dist/')) continue;
      const rel = pathKey.slice('dist/'.length);
      if (!rel) continue;
      if (rel === 'index.html') {
        const transformed = transformEntryHtml(decoder.decode(bytes));
        output.set('index.html', encoder.encode(transformed));
      } else {
        output.set(rel, bytes);
      }
    }
    return { title: analysis.title, analysis, files: output };
  }

  // 2. Static HTML5 / JS / WebGL project: serve directly with root-relative HTML rewrite
  if (analysis.kind === 'static-html') {
    onProgress?.('Preparando projeto HTML5...');
    const output = new Map<string, Uint8Array>();
    for (const [pathKey, bytes] of rawFiles.entries()) {
      if (pathKey === 'index.html') {
        const transformed = transformEntryHtml(decoder.decode(bytes));
        output.set('index.html', encoder.encode(transformed));
      } else {
        output.set(pathKey, bytes);
      }
    }
    return { title: analysis.title, analysis, files: output };
  }

  // 3. Source-build project (React / Vite / TypeScript / JSX): compile locally via esbuild-wasm
  onProgress?.('Inicializando compilador local (WebAssembly)...');
  await ensureEsbuildReady();

  onProgress?.('Compilando TypeScript / JSX e preparando dependências...');
  const output = new Map<string, Uint8Array>();

  // Copy static assets from public/ into root (Vite convention: public/foo.png -> /foo.png)
  // and keep all non-source assets accessible
  for (const [pathKey, bytes] of rawFiles.entries()) {
    if (pathKey.startsWith('node_modules/')) continue;
    if (pathKey.startsWith('public/')) {
      const publicRel = pathKey.slice('public/'.length);
      if (publicRel) output.set(publicRel, bytes);
    } else if (!/\.(tsx?|jsx|mts)$/i.test(pathKey) && pathKey !== 'index.html') {
      output.set(pathKey, bytes);
    }
  }

  const usedOfflineImports: Record<string, string> = {};
  const dynamicImportMap: Record<string, string> = {};
  const collectedTailwindCss: string[] = [];
  let usesTailwind = false;

  const entryHtmlRaw = decoder.decode(rawFiles.get(analysis.entryHtmlPath) ?? new Uint8Array());
  let processedHtml = entryHtmlRaw;
  let entryPoint = analysis.entryScripts[0];

  if (!entryPoint) {
    const inlineMatch = entryHtmlRaw.match(
      /<script\b[^>]*type\s*=\s*(?:"module"|'module'|module)[^>]*>([\s\S]*?)<\/script>/i,
    );
    if (inlineMatch && inlineMatch[1].trim().length > 0) {
      entryPoint = '__inline_entry__.tsx';
      rawFiles.set(entryPoint, encoder.encode(inlineMatch[1]));
      processedHtml = processedHtml.replace(inlineMatch[0], '');
    } else {
      entryPoint = 'src/main.tsx';
    }
  }

  // Collect inline CSS linked directly in index.html if it contains @import "tailwindcss"
  const cssLinkRegex = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
  let cssMatch: RegExpExecArray | null;
  while ((cssMatch = cssLinkRegex.exec(entryHtmlRaw)) !== null) {
    const href = cssMatch[1];
    if (/^(https?:)?\/\//i.test(href)) continue;
    const normCss = normalizeArchivePath(href);
    const cssBytes = rawFiles.get(normCss);
    if (cssBytes) {
      const cssRes = processTailwindCssContent(decoder.decode(cssBytes));
      if (cssRes.usesTailwind) {
        usesTailwind = true;
        collectedTailwindCss.push(cssRes.tailwindCss);
        processedHtml = processedHtml.replace(cssMatch[0], '');
      }
    }
  }

  const virtualPlugin: esbuild.Plugin = {
    name: 'game-runner-virtual-fs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        const spec = args.path;

        // Ignore external HTTP URLs
        if (/^https?:\/\//i.test(spec)) {
          return { path: spec, external: true };
        }

        // Virtual entry point
        if (args.kind === 'entry-point') {
          const cleanEntry = normalizeArchivePath(spec);
          if (rawFiles.has(cleanEntry)) {
            return { path: cleanEntry, namespace: 'zip-fs' };
          }
        }

        // Relative, root-relative, or tsconfig alias resolution inside ZIP
        if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) {
          const resolved = resolveVirtualFile(
            rawFiles,
            spec,
            args.importer || entryPoint,
            analysis.aliases,
          );
          if (resolved) {
            if (isStaticAssetPath(resolved)) {
              return { path: resolved, namespace: 'zip-asset' };
            }
            return { path: resolved, namespace: 'zip-fs' };
          }
          // Check public/ folder for root-relative asset imports
          if (spec.startsWith('/')) {
            const pubCandidate = normalizeArchivePath(`public/${spec}`);
            if (rawFiles.has(pubCandidate)) {
              return { path: spec.slice(1), namespace: 'zip-asset' };
            }
          }
          throw new Error(`Arquivo não encontrado durante a compilação: "${spec}" (importado por "${args.importer}").`);
        }

        // Known offline vendor module
        if (isOfflineVendorPackage(spec)) {
          usedOfflineImports[spec] = OFFLINE_IMPORT_MAP[spec];
          return { path: spec, external: true };
        }

        // Check if node_modules inside the ZIP contains this package
        const inZipNodeModules = resolveNodeModulesInZip(rawFiles, spec);
        if (inZipNodeModules) {
          return { path: inZipNodeModules, namespace: 'zip-fs' };
        }

        // Otherwise resolve from online esm.sh and cache locally in IndexedDB
        await fetchExternalPackageToCache(spec, output, dynamicImportMap);
        return { path: spec, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: 'zip-asset' }, (args) => {
        const cleanAsset = normalizeArchivePath(args.path);
        const bytes = rawFiles.get(cleanAsset) ?? rawFiles.get(`public/${cleanAsset}`);
        if (bytes) {
          output.set(cleanAsset, bytes);
        }
        return {
          contents: `export default "./${cleanAsset}";`,
          loader: 'js',
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'zip-fs' }, (args) => {
        const bytes = rawFiles.get(args.path);
        if (!bytes) {
          throw new Error(`Arquivo ausente no projeto: ${args.path}`);
        }
        const text = decoder.decode(bytes);
        if (args.path.toLowerCase().endsWith('.css')) {
          const tw = processTailwindCssContent(text);
          if (tw.usesTailwind) {
            usesTailwind = true;
            collectedTailwindCss.push(tw.tailwindCss);
            return {
              contents: tw.plainCss,
              loader: 'css',
            };
          }
        }
        return {
          contents: text,
          loader: getEsbuildLoader(args.path),
        };
      });
    },
  };

  let result: esbuild.BuildResult;
  try {
    result = await esbuild.build({
      entryPoints: [entryPoint],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: ['es2020'],
      outdir: 'dist-virtual',
      entryNames: 'bundle',
      jsx: 'automatic',
      minify: true,
      sourcemap: false,
      plugins: [virtualPlugin],
      define: {
        'process.env.NODE_ENV': '"production"',
        'import.meta.env.DEV': 'false',
        'import.meta.env.PROD': 'true',
        'import.meta.env.MODE': '"production"',
        'import.meta.env.BASE_URL': '"./"',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Falha ao compilar o projeto: ${message}`);
  }

  const extraCssFiles: string[] = [];
  const generatedScripts: string[] = [];

  for (const outFile of result.outputFiles ?? []) {
    const fileName = outFile.path.split('/').pop() ?? 'bundle.js';
    if (fileName.endsWith('.css')) {
      if (outFile.contents.byteLength > 0) {
        output.set(fileName, outFile.contents);
        extraCssFiles.push(fileName);
      }
    } else if (fileName.endsWith('.js')) {
      output.set(fileName, outFile.contents);
      generatedScripts.push(fileName);
    }
  }

  // Ensure default react / jsx-runtime mappings are included when react is used
  const combinedImportMap: Record<string, string> = {
    ...OFFLINE_IMPORT_MAP,
    ...usedOfflineImports,
    ...dynamicImportMap,
  };

  const finalHtml = transformEntryHtml(processedHtml, {
    importMap: combinedImportMap,
    replaceModuleScriptsWith: generatedScripts.length > 0 ? generatedScripts : ['bundle.js'],
    extraCssFiles,
    useTailwindBrowser: usesTailwind,
    tailwindInlineCss: usesTailwind ? collectedTailwindCss.join('\n') : null,
  });

  output.set('index.html', encoder.encode(finalHtml));

  // Make sure every file has valid MIME type coverage (for sanity)
  for (const key of output.keys()) {
    getMimeType(key);
  }

  return {
    title: analysis.title,
    analysis,
    files: output,
  };
}
