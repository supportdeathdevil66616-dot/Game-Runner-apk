import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { getMimeType, normalizeArchivePath } from './mimeTypes';
import { extractZipBuffer } from './zipExtractor';
import { analyzeProjectFiles } from './projectAnalyzer';
import { transformEntryHtml } from './htmlTransform';
import { normalizeBasePath, withBasePath } from './basePath';
import { resolveVirtualFile, getOfflineImportMap } from './virtualResolver';

test('getMimeType resolves web, audio, and 3D asset types accurately', () => {
  assert.equal(getMimeType('index.html'), 'text/html; charset=utf-8');
  assert.equal(getMimeType('bundle.mjs'), 'application/javascript; charset=utf-8');
  assert.equal(getMimeType('models/ship.glb'), 'model/gltf-binary');
  assert.equal(getMimeType('models/scene.gltf'), 'model/gltf+json; charset=utf-8');
  assert.equal(getMimeType('sfx/laser.ogg'), 'audio/ogg');
  assert.equal(getMimeType('esbuild.wasm'), 'application/wasm');
});

test('normalizeArchivePath strips traversal and backslashes safely', () => {
  assert.equal(normalizeArchivePath('\\src\\..\\assets\\ship.glb'), 'assets/ship.glb');
  assert.equal(normalizeArchivePath('../../etc/passwd'), 'etc/passwd');
});

test('extractZipBuffer strips single common root folder and ignores __MACOSX', async () => {
  const archive = zipSync({
    'my-ai-game/index.html': strToU8('<!doctype html><title>Space Runner</title><script type="module" src="/src/main.tsx"></script>'),
    'my-ai-game/src/main.tsx': strToU8('console.log("ok")'),
    'my-ai-game/__MACOSX/._index.html': strToU8('junk'),
    'my-ai-game/.DS_Store': strToU8('junk'),
  });

  const files = await extractZipBuffer(archive);
  assert.equal(files.has('index.html'), true);
  assert.equal(files.has('src/main.tsx'), true);
  assert.equal(files.has('__MACOSX/._index.html'), false);
  assert.equal(files.has('.DS_Store'), false);
});

test('extractZipBuffer rejects empty buffer with clear message', async () => {
  await assert.rejects(() => extractZipBuffer(new Uint8Array()), /vazio/i);
});

test('analyzeProjectFiles classifies prebuilt dist, static HTML5, source-build, and unsupported projects', () => {
  // 1. Static HTML5
  const staticMap = new Map<string, Uint8Array>([
    ['index.html', strToU8('<title>Arcade 2D</title><script type="module" src="./game.js"></script>')],
    ['game.js', strToU8('console.log("start");')],
  ]);
  const staticRes = analyzeProjectFiles(staticMap, 'arcade.zip');
  assert.equal(staticRes.kind, 'static-html');
  assert.equal(staticRes.title, 'Arcade 2D');

  // 2. Prebuilt dist/
  const distMap = new Map<string, Uint8Array>([
    ['index.html', strToU8('<script type="module" src="/src/main.tsx"></script>')],
    ['dist/index.html', strToU8('<title>Built Game</title><script type="module" src="/assets/index.js"></script>')],
    ['dist/assets/index.js', strToU8('console.log("built");')],
  ]);
  const distRes = analyzeProjectFiles(distMap, 'built.zip');
  assert.equal(distRes.kind, 'prebuilt-dist');
  assert.equal(distRes.rootPrefix, 'dist/');

  // 3. Unbuilt Google AI Studio React/Vite/TS export (even if express is in package.json without server.ts)
  const aiStudioMap = new Map<string, Uint8Array>([
    ['package.json', strToU8(JSON.stringify({ name: 'neon-arena', dependencies: { react: '^19.0.0', express: '^4.21.0' } }))],
    ['tsconfig.json', strToU8(JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }))],
    ['index.html', strToU8('<title>Neon Arena</title><script type="module" src="/src/main.tsx"></script>')],
    ['src/main.tsx', strToU8('import App from "@/App";')],
    ['src/App.tsx', strToU8('export default function App() { return null; }')],
  ]);
  const sourceRes = analyzeProjectFiles(aiStudioMap, 'neon.zip');
  assert.equal(sourceRes.kind, 'source-build');
  assert.deepEqual(sourceRes.entryScripts, ['src/main.tsx']);
  assert.equal(sourceRes.title, 'Neon Arena');

  // 4. Backend-dependent project rejected objectively
  const backendMap = new Map<string, Uint8Array>([
    ['index.html', strToU8('<script type="module" src="/src/main.tsx"></script>')],
    ['server.ts', strToU8('import express from "express";')],
    ['src/main.tsx', strToU8('fetch("/api/scores")')],
  ]);
  const backendRes = analyzeProjectFiles(backendMap, 'api-app.zip');
  assert.equal(backendRes.kind, 'unsupported');
  assert.match(backendRes.unsupportedReason ?? '', /server\.ts/i);

  // 5. Missing index.html rejected objectively
  const noHtmlMap = new Map<string, Uint8Array>([['readme.txt', strToU8('hello')]]);
  const noHtmlRes = analyzeProjectFiles(noHtmlMap, 'broken.zip');
  assert.equal(noHtmlRes.kind, 'unsupported');
  assert.match(noHtmlRes.unsupportedReason ?? '', /index\.html/i);
});

test('transformEntryHtml rewrites root-relative URLs while preserving /vendor/ and merges importmap', () => {
  const rawHtml = `<!doctype html><html><head><title>G</title><link rel="stylesheet" href="/assets/style.css"></head><body><script type="module" src="/src/main.tsx"></script></body></html>`;
  const out = transformEntryHtml(rawHtml, {
    importMap: { react: '/vendor/libs/react.mjs' },
    replaceModuleScriptsWith: ['bundle.js'],
    useTailwindBrowser: true,
    tailwindInlineCss: '@import "tailwindcss";',
  });

  assert.match(out, /href="\.\/assets\/style\.css"/);
  assert.match(out, /"react": "\/vendor\/libs\/react\.mjs"/);
  assert.match(out, /<script src="\/vendor\/tailwindcss-browser\.js"><\/script>/);
  assert.match(out, /<style type="text\/tailwindcss">/);
  assert.match(out, /<script type="module" src="\.\/bundle\.js"><\/script>/);
  assert.equal(out.includes('/src/main.tsx'), false);
});

test('resolveVirtualFile resolves relative imports and tsconfig aliases', () => {
  const files = new Map<string, Uint8Array>([
    ['src/main.tsx', strToU8('')],
    ['src/App.tsx', strToU8('')],
    ['src/game/engine.ts', strToU8('')],
    ['components/Hud.tsx', strToU8('')],
  ]);

  assert.equal(
    resolveVirtualFile(files, './App', 'src/main.tsx', { '@/*': ['./*'] }),
    'src/App.tsx',
  );
  assert.equal(
    resolveVirtualFile(files, './game/engine', 'src/App.tsx', { '@/*': ['./*'] }),
    'src/game/engine.ts',
  );
  assert.equal(
    resolveVirtualFile(files, '@/components/Hud', 'src/App.tsx', { '@/*': ['./*'] }),
    'components/Hud.tsx',
  );
});

test('extractZipBuffer unwraps nested wrapper directories until index.html reaches root', async () => {
  const archive = zipSync({
    'outer/inner/index.html': strToU8('<title>Nested Game</title><canvas></canvas>'),
    'outer/inner/main.js': strToU8('console.log("nested");'),
  });
  const files = await extractZipBuffer(archive);
  assert.equal(files.has('index.html'), true);
  assert.equal(files.has('main.js'), true);
});

test('analyzeProjectFiles keeps classic UMD scripts as static-html even with import-like strings', () => {
  const classicMap = new Map<string, Uint8Array>([
    ['index.html', strToU8('<title>Phaser Game</title><script src="./phaser.min.js"></script><script src="./game.js"></script>')],
    ['phaser.min.js', strToU8('/* doc: import x from "phaser" */ window.Phaser = {};')],
    ['game.js', strToU8('console.log(window.Phaser);')],
  ]);
  const res = analyzeProjectFiles(classicMap, 'phaser.zip');
  assert.equal(res.kind, 'static-html');
});

test('transformEntryHtml gives local importMap precedence, strips base href, swaps Tailwind CDN, and keeps classic scripts', () => {
  const rawHtml = `<!doctype html><html><head><base href="/"><script src="https://cdn.tailwindcss.com"></script><script type="importmap">{"imports":{"react":"https://aistudiocdn.com/react@^19.0.0","react/":"https://aistudiocdn.com/react@^19.0.0/"}}</script></head><body><script src="./phaser.min.js"></script><script type="module" src="/src/main.tsx"></script></body></html>`;
  const out = transformEntryHtml(rawHtml, {
    importMap: { react: '/vendor/libs/react.mjs', 'react/jsx-runtime': '/vendor/libs/react-jsx-runtime.mjs' },
    replaceModuleScriptsWith: ['bundle.js'],
  });

  assert.equal(out.includes('<base'), false);
  assert.match(out, /<script src="\/vendor\/tailwindcss-browser\.js"><\/script>/);
  assert.match(out, /"react": "\/vendor\/libs\/react\.mjs"/);
  assert.equal(out.includes('aistudiocdn.com/react'), false);
  assert.match(out, /<script src="\.\/phaser\.min\.js"><\/script>/);
  assert.match(out, /window\.process = window\.process/);
});

test('analyzeProjectFiles extracts dependencyVersions from package.json', () => {
  const pkgMap = new Map<string, Uint8Array>([
    ['package.json', strToU8(JSON.stringify({ dependencies: { 'simplex-noise': '^2.4.0', three: '^0.160.0' } }))],
    ['index.html', strToU8('<script type="module" src="/src/main.tsx"></script>')],
    ['src/main.tsx', strToU8('console.log(1)')],
  ]);
  const res = analyzeProjectFiles(pkgMap, 'voxel.zip');
  assert.equal(res.kind, 'source-build');
  assert.equal(res.dependencyVersions?.['simplex-noise'], '^2.4.0');
});

test('basePath helpers and transformEntryHtml support GitHub Pages subpaths', () => {
  assert.equal(normalizeBasePath(undefined), '/');
  assert.equal(normalizeBasePath('/Game-Runner-apk'), '/Game-Runner-apk/');
  assert.equal(normalizeBasePath('Game-Runner-apk/'), '/Game-Runner-apk/');
  assert.equal(withBasePath('__game__/ping', '/Game-Runner-apk/'), '/Game-Runner-apk/__game__/ping');
  assert.equal(withBasePath('/vendor/esbuild.wasm', '/Game-Runner-apk/'), '/Game-Runner-apk/vendor/esbuild.wasm');

  const subImportMap = getOfflineImportMap('/Game-Runner-apk/');
  assert.equal(subImportMap.react, '/Game-Runner-apk/vendor/libs/react.mjs');

  const rawHtml = `<!doctype html><html><head><script src="https://cdn.tailwindcss.com"></script></head><body><script type="module" src="/src/main.tsx"></script></body></html>`;
  const out = transformEntryHtml(rawHtml, {
    basePath: '/Game-Runner-apk/',
    importMap: subImportMap,
    replaceModuleScriptsWith: ['bundle.js'],
    useTailwindBrowser: true,
    tailwindInlineCss: '@import "tailwindcss";',
  });

  assert.match(out, /"react": "\/Game-Runner-apk\/vendor\/libs\/react\.mjs"/);
  assert.match(out, /<script src="\/Game-Runner-apk\/vendor\/tailwindcss-browser\.js"><\/script>/);
});


