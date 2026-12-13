import { Capacitor } from '@capacitor/core';
import * as esbuild from 'esbuild-wasm';
import { withBasePath } from './basePath';
import { getMimeType, normalizeArchivePath } from './mimeTypes';
import type { ProjectAnalysis } from './projectAnalyzer';
import { transformEntryHtml } from './htmlTransform';
import {
  OFFLINE_IMPORT_MAP,
  getPackageRootName,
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
      const wasmAbsUrl = new URL(withBasePath('vendor/esbuild.wasm'), window.location.origin).href;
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
  if (lower.endsWith('.jsx') || lower.endsWith('.js')) return 'jsx';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.css')) return 'css';
  return 'js';
}

function hashUrlToFilename(urlStr: string): string {
  let h = 2166136261;
  for (let i = 0; i < urlStr.length; i++) {
    h ^= urlStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const cleanHint = urlStr
    .replace(/^https?:\/\/esm\.sh\//i, '')
    .split('?')[0]
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(-40);
  return `${cleanHint}_${(h >>> 0).toString(36)}.mjs`;
}

function mapExternalToOfflineBare(spec: string): string | null {
  if (isOfflineVendorPackage(spec)) return spec;
  const clean = spec.replace(/^https?:\/\/esm\.sh\//i, '').replace(/^\//, '');
  if (/^react@[^/]+\/?$/.test(clean)) return 'react';
  if (/^react@[^/]+\/jsx-runtime/.test(clean)) return 'react/jsx-runtime';
  if (/^react@[^/]+\/jsx-dev-runtime/.test(clean)) return 'react/jsx-dev-runtime';
  if (/^react-dom@[^/]+\/?$/.test(clean)) return 'react-dom';
  if (/^react-dom@[^/]+\/client/.test(clean)) return 'react-dom/client';
  if (/^three@[^/]+\/?$/.test(clean)) return 'three';
  return null;
}

async function cacheEsmModuleRecursive(
  targetUrl: string,
  extraFiles: Map<string, Uint8Array>,
  urlToCachedFile: Map<string, string>,
  inFlight: Set<string>,
): Promise<string> {
  const existing = urlToCachedFile.get(targetUrl);
  if (existing) return existing;

  const fileName = hashUrlToFilename(targetUrl);
  const relPath = `__vendor_cache__/${fileName}`;
  urlToCachedFile.set(targetUrl, fileName);

  if (inFlight.has(targetUrl)) return fileName;
  inFlight.add(targetUrl);

  let response: Response;
  try {
    response = await fetch(targetUrl);
  } catch {
    throw new Error(
      `Não foi possível baixar a dependência externa "${targetUrl}" para preparação offline.`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Dependência externa não encontrada para preparação automática (HTTP ${response.status}).`,
    );
  }

  const finalUrl = response.url || targetUrl;
  const contentType = response.headers.get('content-type') ?? '';
  const body = await response.text();

  if (contentType.includes('text/css')) {
    const cssRel = `__vendor_cache__/${fileName.replace(/\.mjs$/, '.css')}`;
    extraFiles.set(cssRel, encoder.encode(body));
    const cssInjector = `const l=document.createElement('link');l.rel='stylesheet';l.href='./${cssRel}';document.head.appendChild(l);export {};`;
    extraFiles.set(relPath, encoder.encode(cssInjector));
    return fileName;
  }

  // Rewrite all static/dynamic module specifiers referencing esm.sh paths or relative chunks
  const subTargets = new Map<string, string>();
  const importRegex = /(\b(?:from|import)\s*\(?\s*["'])([^"']+)(["'])/g;
  let m: RegExpExecArray | null;
  while ((m = importRegex.exec(body)) !== null) {
    const rawSpec = m[2];
    const offlineBare = mapExternalToOfflineBare(rawSpec);
    if (offlineBare) {
      subTargets.set(rawSpec, offlineBare);
      continue;
    }
    if (
      rawSpec.startsWith('/') ||
      rawSpec.startsWith('./') ||
      rawSpec.startsWith('../') ||
      /^https?:\/\/esm\.sh\//i.test(rawSpec)
    ) {
      const resolvedUrl = new URL(rawSpec, finalUrl).href;
      if (!subTargets.has(rawSpec)) {
        const subFile = await cacheEsmModuleRecursive(
          resolvedUrl,
          extraFiles,
          urlToCachedFile,
          inFlight,
        );
        subTargets.set(rawSpec, `./${subFile}`);
      }
    }
  }

  const rewritten = body.replace(
    /(\b(?:from|import)\s*\(?\s*["'])([^"']+)(["'])/g,
    (full, prefix: string, rawSpec: string, suffix: string) => {
      const replacement = subTargets.get(rawSpec);
      return replacement ? `${prefix}${replacement}${suffix}` : full;
    },
  );

  extraFiles.set(relPath, encoder.encode(rewritten));
  return fileName;
}

function buildVersionedEsmSpecifier(
  specifier: string,
  dependencyVersions?: Record<string, string>,
): string {
  if (!dependencyVersions) return specifier;
  const rootPkg = getPackageRootName(specifier);
  if (rootPkg === 'react' || rootPkg === 'react-dom' || rootPkg === 'three') {
    return specifier;
  }
  const declared = dependencyVersions[rootPkg];
  if (!declared || /^(?:workspace:|file:|link:|git|https?:)/i.test(declared)) {
    return specifier;
  }
  const cleanVer = declared.trim();
  if (!cleanVer || cleanVer === '*' || cleanVer === 'latest') {
    return specifier;
  }
  if (specifier === rootPkg) {
    return `${rootPkg}@${cleanVer}`;
  }
  const subpath = specifier.slice(rootPkg.length);
  return `${rootPkg}@${cleanVer}${subpath}`;
}

async function fetchExternalPackageToCache(
  specifier: string,
  extraFiles: Map<string, Uint8Array>,
  dynamicImportMap: Record<string, string>,
  urlToCachedFile: Map<string, string>,
  dependencyVersions?: Record<string, string>,
): Promise<string> {
  if (dynamicImportMap[specifier]) {
    return dynamicImportMap[specifier];
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error(
      `O pacote "${specifier}" não está incluído no ZIP nem no cache offline do Game Runner. Conecte-se à internet na primeira importação ou exporte o projeto compilado (dist/).`,
    );
  }

  const versioned = buildVersionedEsmSpecifier(specifier, dependencyVersions);
  const esmUrl = `https://esm.sh/${versioned}?bundle&external=react,react-dom,three`;
  const entryFileName = await cacheEsmModuleRecursive(
    esmUrl,
    extraFiles,
    urlToCachedFile,
    new Set(),
  );
  const localUrl = `./__vendor_cache__/${entryFileName}`;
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
  const urlToCachedFile = new Map<string, string>();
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

  // Collect inline CSS linked directly in index.html if it contains @import "tailwindcss" (any attribute order)
  const linkTagRegex = /<link\b([^>]*)>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkTagRegex.exec(entryHtmlRaw)) !== null) {
    const attrs = linkMatch[1];
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1];
    if (/^(https?:)?\/\//i.test(href)) continue;
    const normCss = normalizeArchivePath(href);
    const cssBytes = rawFiles.get(normCss);
    if (cssBytes) {
      const cssRes = processTailwindCssContent(decoder.decode(cssBytes));
      if (cssRes.usesTailwind) {
        usesTailwind = true;
        collectedTailwindCss.push(cssRes.tailwindCss);
        processedHtml = processedHtml.replace(linkMatch[0], '');
      }
    }
  }

  const compiledWorkers = new Map<string, string>();
  const workerFormats = new Map<string, 'iife' | 'esm'>();
  const vendorTextCache = new Map<string, string>();

  async function loadVendorText(vendorUrlPath: string): Promise<string> {
    const cached = vendorTextCache.get(vendorUrlPath);
    if (cached !== undefined) return cached;
    const absUrl = new URL(vendorUrlPath, window.location.origin).href;
    const res = await fetch(absUrl);
    if (!res.ok) {
      throw new Error(`Falha ao carregar biblioteca local "${vendorUrlPath}" (HTTP ${res.status}).`);
    }
    const text = await res.text();
    vendorTextCache.set(vendorUrlPath, text);
    return text;
  }

  async function rewriteWorkerAndAssetUrls(
    sourceText: string,
    importerPath: string,
  ): Promise<string> {
    let rewritten = sourceText;

    // 1. Rewrite Vite `new URL('./worker.ts', import.meta.url)` and static asset URLs
    const urlMetaRegex = /new\s+URL\s*\(\s*(['"`])([^'"`\n]+)\1\s*,\s*import\.meta\.url\s*,?\s*\)/g;
    const urlMatches = [...rewritten.matchAll(urlMetaRegex)];
    if (urlMatches.length > 0) {
      const replacements = new Map<string, string>();
      for (const m of urlMatches) {
        const fullExpr = m[0];
        const rawSpec = m[2];
        if (replacements.has(fullExpr)) continue;
        if (/^(?:https?:)?\/\//i.test(rawSpec) || rawSpec.startsWith('data:') || rawSpec.startsWith('blob:')) {
          continue;
        }
        let resolved = resolveVirtualFile(rawFiles, rawSpec, importerPath, analysis.aliases);
        if (!resolved && rawSpec.startsWith('/')) {
          const pubCandidate = normalizeArchivePath(`public/${rawSpec}`);
          if (rawFiles.has(pubCandidate)) {
            const cleanRel = normalizeArchivePath(rawSpec);
            output.set(cleanRel, rawFiles.get(pubCandidate)!);
            resolved = cleanRel;
          }
        }
        if (!resolved) continue;

        if (/\.(?:tsx?|jsx|mts|mjs|js)$/i.test(resolved)) {
          const workerFileName = await compileWorkerFile(resolved);
          replacements.set(fullExpr, `new URL("./${workerFileName}", import.meta.url)`);
        } else {
          const bytes = rawFiles.get(resolved);
          if (bytes) output.set(resolved, bytes);
          replacements.set(fullExpr, `new URL("./${resolved}", import.meta.url)`);
        }
      }
      for (const [orig, next] of replacements.entries()) {
        rewritten = rewritten.split(orig).join(next);
      }
    }

    // 2. Rewrite direct `new Worker('./chunkWorker.ts', ...)` / `new SharedWorker(...)` string literals
    const directWorkerRegex = /new\s+(Shared)?Worker\s*\(\s*(['"])([^'"\n]+)\2/g;
    const directMatches = [...rewritten.matchAll(directWorkerRegex)];
    if (directMatches.length > 0) {
      const directReplacements = new Map<string, string>();
      for (const m of directMatches) {
        const fullPrefix = m[0];
        const isShared = m[1] ?? '';
        const rawSpec = m[3];
        if (directReplacements.has(fullPrefix)) continue;
        if (/^(?:https?:)?\/\//i.test(rawSpec) || rawSpec.startsWith('data:') || rawSpec.startsWith('blob:')) {
          continue;
        }
        let resolved = resolveVirtualFile(rawFiles, rawSpec, importerPath, analysis.aliases);
        if (!resolved && rawSpec.startsWith('/')) {
          const pubCandidate = normalizeArchivePath(`public/${rawSpec}`);
          if (rawFiles.has(pubCandidate)) {
            resolved = pubCandidate;
          }
        }
        if (resolved && /\.(?:tsx?|jsx|mts|mjs|js)$/i.test(resolved)) {
          const workerFileName = await compileWorkerFile(resolved);
          directReplacements.set(
            fullPrefix,
            `new ${isShared}Worker(new URL("./${workerFileName}", import.meta.url).href`,
          );
        }
      }
      for (const [orig, next] of directReplacements.entries()) {
        rewritten = rewritten.split(orig).join(next);
      }
    }

    return rewritten;
  }

  async function compileWorkerFile(workerEntryPath: string): Promise<string> {
    const existing = compiledWorkers.get(workerEntryPath);
    if (existing) return existing;

    const workerName = `worker_${hashUrlToFilename(workerEntryPath).replace(/\.mjs$/, '.js')}`;
    compiledWorkers.set(workerEntryPath, workerName);

    const workerPlugin: esbuild.Plugin = {
      name: 'game-runner-worker-fs',
      setup(workerBuild) {
        workerBuild.onResolve({ filter: /.*/ }, async (wArgs) => {
          const spec = wArgs.path;
          if (/^https?:\/\//i.test(spec)) {
            return { path: spec, external: true };
          }
          if (wArgs.kind === 'entry-point') {
            const cleanEntry = normalizeArchivePath(spec);
            if (rawFiles.has(cleanEntry)) {
              return { path: cleanEntry, namespace: 'w-fs' };
            }
          }

          if (wArgs.namespace === 'w-vendor') {
            if (spec.startsWith('./') || spec.startsWith('../')) {
              const baseUrl = new URL(wArgs.importer, 'https://local.invalid').pathname;
              const resolvedVendor = new URL(spec, `https://local.invalid${baseUrl}`).pathname;
              return { path: resolvedVendor, namespace: 'w-vendor' };
            }
          }

          if (wArgs.namespace === 'w-cache') {
            if (isOfflineVendorPackage(spec)) {
              return { path: OFFLINE_IMPORT_MAP[spec], namespace: 'w-vendor' };
            }
            if (spec.startsWith('./') || spec.startsWith('../')) {
              const resolvedCache = normalizeArchivePath(
                `${wArgs.importer.includes('/') ? wArgs.importer.slice(0, wArgs.importer.lastIndexOf('/')) : ''}/${spec}`,
              );
              return { path: resolvedCache, namespace: 'w-cache' };
            }
          }

          const queryIdx = spec.indexOf('?');
          const querySuffix = queryIdx >= 0 ? spec.slice(queryIdx + 1) : '';
          const isRawImport = /(?:^|&)raw(?:=|&|$)/.test(querySuffix);
          const isUrlImport = /(?:^|&)url(?:=|&|$)/.test(querySuffix);
          const isWorkerImport = /(?:^|&)worker(?:=|&|$)/.test(querySuffix);

          if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) {
            const resolved = resolveVirtualFile(
              rawFiles,
              spec,
              wArgs.importer || workerEntryPath,
              analysis.aliases,
            );
            if (resolved) {
              if (isWorkerImport) return { path: `${resolved}?${querySuffix}`, namespace: 'w-worker' };
              if (isRawImport) return { path: resolved, namespace: 'w-raw' };
              if (isUrlImport || isStaticAssetPath(resolved)) return { path: resolved, namespace: 'w-asset' };
              return { path: resolved, namespace: 'w-fs' };
            }
            if (spec.startsWith('/')) {
              const cleanSpec = spec.split('?')[0];
              const pubCandidate = normalizeArchivePath(`public/${cleanSpec}`);
              if (rawFiles.has(pubCandidate)) {
                return { path: cleanSpec.slice(1), namespace: 'w-asset' };
              }
            }
            throw new Error(`Arquivo de worker não encontrado: "${spec}"`);
          }

          // Bundle offline vendor libs directly into the self-contained worker (Workers don't use <importmap>)
          if (isOfflineVendorPackage(spec)) {
            return { path: OFFLINE_IMPORT_MAP[spec], namespace: 'w-vendor' };
          }

          const inZip = resolveNodeModulesInZip(rawFiles, spec);
          if (inZip) {
            return { path: inZip, namespace: 'w-fs' };
          }

          const localCached = await fetchExternalPackageToCache(
            spec,
            output,
            dynamicImportMap,
            urlToCachedFile,
            analysis.dependencyVersions,
          );
          return { path: localCached.replace(/^\.\//, ''), namespace: 'w-cache' };
        });

        workerBuild.onLoad({ filter: /.*/, namespace: 'w-vendor' }, async (wArgs) => {
          const text = await loadVendorText(wArgs.path);
          return { contents: text, loader: 'js' };
        });

        workerBuild.onLoad({ filter: /.*/, namespace: 'w-cache' }, (wArgs) => {
          const bytes = output.get(wArgs.path);
          if (!bytes) {
            throw new Error(`Pacote em cache ausente no worker: ${wArgs.path}`);
          }
          return { contents: decoder.decode(bytes), loader: 'js' };
        });

        workerBuild.onLoad({ filter: /.*/, namespace: 'w-raw' }, (wArgs) => {
          const bytes = rawFiles.get(wArgs.path);
          if (!bytes) throw new Error(`Arquivo ausente no worker: ${wArgs.path}`);
          return { contents: `export default ${JSON.stringify(decoder.decode(bytes))};`, loader: 'js' };
        });

        workerBuild.onLoad({ filter: /.*/, namespace: 'w-asset' }, (wArgs) => {
          const cleanAsset = normalizeArchivePath(wArgs.path);
          const bytes = rawFiles.get(cleanAsset) ?? rawFiles.get(`public/${cleanAsset}`);
          if (bytes) output.set(cleanAsset, bytes);
          return { contents: `export default "./${cleanAsset}";`, loader: 'js' };
        });

        workerBuild.onLoad({ filter: /.*/, namespace: 'w-worker' }, async (wArgs) => {
          const [pathOnly, q = ''] = wArgs.path.split('?');
          const nestedName = await compileWorkerFile(pathOnly);
          if (/(?:^|&)url(?:=|&|$)/.test(q)) {
            return { contents: `export default new URL("./${nestedName}", self.location.href).href;`, loader: 'js' };
          }
          const isEsm = workerFormats.get(nestedName) === 'esm';
          const workerOptsExpr = isEsm ? 'Object.assign({ type: "module" }, opts || {})' : 'opts';
          return {
            contents: `const _u = new URL("./${nestedName}", self.location.href).href;\nexport default class ViteWorker extends Worker { constructor(opts) { super(_u, ${workerOptsExpr}); } }\n`,
            loader: 'js',
          };
        });

        workerBuild.onLoad({ filter: /.*/, namespace: 'w-fs' }, async (wArgs) => {
          const bytes = rawFiles.get(wArgs.path);
          if (!bytes) {
            throw new Error(`Arquivo ausente no worker: ${wArgs.path}`);
          }
          let text = decoder.decode(bytes);
          if (/\.(?:tsx?|jsx|mts|mjs|js)$/i.test(wArgs.path)) {
            text = await rewriteWorkerAndAssetUrls(text, wArgs.path);
          }
          return {
            contents: text,
            loader: getEsbuildLoader(wArgs.path),
          };
        });
      },
    };

    const commonWorkerBuildOpts: esbuild.BuildOptions = {
      entryPoints: [workerEntryPath],
      bundle: true,
      write: false,
      platform: 'browser',
      target: ['es2020'],
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      plugins: [workerPlugin],
      banner: {
        js: 'var global = globalThis; var process = globalThis.process || { env: { NODE_ENV: "production" } };',
      },
      define: {
        'process.env.NODE_ENV': '"production"',
        'import.meta.env.DEV': 'false',
        'import.meta.env.PROD': 'true',
        'import.meta.env.MODE': '"production"',
        'import.meta.env.BASE_URL': '"./"',
        'import.meta.url': 'self.location.href',
        global: 'globalThis',
      },
    };

    let workerResult: esbuild.BuildResult;
    let builtFormat: 'iife' | 'esm' = 'iife';
    try {
      workerResult = await esbuild.build({
        ...commonWorkerBuildOpts,
        format: 'iife',
      });
    } catch {
      builtFormat = 'esm';
      workerResult = await esbuild.build({
        ...commonWorkerBuildOpts,
        format: 'esm',
      });
    }

    const workerCode = workerResult.outputFiles?.[0]?.contents ?? new Uint8Array();
    output.set(workerName, workerCode);
    workerFormats.set(workerName, builtFormat);
    return workerName;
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

        // Check Vite query suffixes (?raw, ?url, ?worker)
        const queryIdx = spec.indexOf('?');
        const querySuffix = queryIdx >= 0 ? spec.slice(queryIdx + 1) : '';
        const isRawImport = /(?:^|&)raw(?:=|&|$)/.test(querySuffix);
        const isUrlImport = /(?:^|&)url(?:=|&|$)/.test(querySuffix);
        const isWorkerImport = /(?:^|&)worker(?:=|&|$)/.test(querySuffix);

        // Relative, root-relative, or tsconfig alias resolution inside ZIP
        if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) {
          const resolved = resolveVirtualFile(
            rawFiles,
            spec,
            args.importer || entryPoint,
            analysis.aliases,
          );
          if (resolved) {
            if (isWorkerImport) {
              return { path: `${resolved}?${querySuffix}`, namespace: 'zip-worker' };
            }
            if (isRawImport) {
              return { path: resolved, namespace: 'zip-raw' };
            }
            if (isUrlImport || isStaticAssetPath(resolved)) {
              return { path: resolved, namespace: 'zip-asset' };
            }
            return { path: resolved, namespace: 'zip-fs' };
          }
          // Check public/ folder for root-relative asset imports
          if (spec.startsWith('/')) {
            const cleanSpec = spec.split('?')[0];
            const pubCandidate = normalizeArchivePath(`public/${cleanSpec}`);
            if (rawFiles.has(pubCandidate)) {
              return { path: cleanSpec.slice(1), namespace: 'zip-asset' };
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

        // Otherwise resolve from online esm.sh and recursively cache module graph locally
        await fetchExternalPackageToCache(
          spec,
          output,
          dynamicImportMap,
          urlToCachedFile,
          analysis.dependencyVersions,
        );
        return { path: spec, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: 'zip-worker' }, async (args) => {
        const [workerEntryPath, querySuffix = ''] = args.path.split('?');
        const workerName = await compileWorkerFile(workerEntryPath);
        if (/(?:^|&)url(?:=|&|$)/.test(querySuffix)) {
          return {
            contents: `export default new URL("./${workerName}", import.meta.url).href;\n`,
            loader: 'js',
          };
        }
        const isEsm = workerFormats.get(workerName) === 'esm';
        const workerOptsExpr = isEsm ? 'Object.assign({ type: "module" }, opts || {})' : 'opts';
        return {
          contents: `const _u = new URL("./${workerName}", import.meta.url).href;\nexport default class ViteWorker extends Worker { constructor(opts) { super(_u, ${workerOptsExpr}); } }\n`,
          loader: 'js',
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'zip-raw' }, (args) => {
        const bytes = rawFiles.get(args.path);
        if (!bytes) {
          throw new Error(`Arquivo ausente no projeto: ${args.path}`);
        }
        return {
          contents: `export default ${JSON.stringify(decoder.decode(bytes))};`,
          loader: 'js',
        };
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

      build.onLoad({ filter: /.*/, namespace: 'zip-fs' }, async (args) => {
        const bytes = rawFiles.get(args.path);
        if (!bytes) {
          throw new Error(`Arquivo ausente no projeto: ${args.path}`);
        }
        let text = decoder.decode(bytes);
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
        if (/\.(?:tsx?|jsx|mts|mjs|js)$/i.test(args.path)) {
          text = await rewriteWorkerAndAssetUrls(text, args.path);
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
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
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
