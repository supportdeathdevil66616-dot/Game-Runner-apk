import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const rootDir = process.cwd();
const publicDir = path.join(rootDir, 'public');
const vendorDir = path.join(publicDir, 'vendor');
const libsDir = path.join(vendorDir, 'libs');
const threeAddonsDir = path.join(libsDir, 'three-addons');

fs.mkdirSync(libsDir, { recursive: true });
fs.mkdirSync(path.join(threeAddonsDir, 'controls'), { recursive: true });
fs.mkdirSync(path.join(threeAddonsDir, 'loaders'), { recursive: true });

// 1. Copy esbuild.wasm and @tailwindcss/browser runtime for 100% offline compilation & styling
fs.copyFileSync(
  path.join(rootDir, 'node_modules/esbuild-wasm/esbuild.wasm'),
  path.join(vendorDir, 'esbuild.wasm'),
);
fs.copyFileSync(
  path.join(rootDir, 'node_modules/@tailwindcss/browser/dist/index.global.js'),
  path.join(vendorDir, 'tailwindcss-browser.js'),
);

function esmExternalShimPlugin(externals) {
  const extSet = new Set(externals);
  return {
    name: 'esm-external-shim',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === 'esm-shim') return null;
        if (extSet.has(args.path)) {
          return { path: args.path, namespace: 'esm-shim' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'esm-shim' }, (args) => {
        const target = args.path;
        return {
          contents: `import * as _ns from ${JSON.stringify(target + '?__ext_shim__')}; module.exports = (_ns && _ns.default) ? _ns.default : _ns;`,
          loader: 'js',
        };
      });
      build.onResolve({ filter: /\?__ext_shim__$/ }, (args) => {
        return { path: args.path.replace(/\?__ext_shim__$/, ''), external: true };
      });
    },
  };
}

function exactExternalPlugin(externals) {
  const extSet = new Set(externals);
  return {
    name: 'exact-external',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (extSet.has(args.path)) {
          return { path: args.path, external: true };
        }
        return null;
      });
    },
  };
}

// 2. Build CJS-to-ESM wrapper bundles so named imports work cleanly in native importmaps
function buildCjsReexportBundle(pkgName, outFile, externals = []) {
  const mod = require(pkgName);
  const exportKeys = Object.keys(mod).filter(
    (k) => k !== 'default' && k !== '__esModule' && /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k),
  );
  const entryContents = `
import * as _modNS from ${JSON.stringify(pkgName)};
const _mod = (_modNS && _modNS.default) ? _modNS.default : _modNS;
export default _mod;
${exportKeys.map((k) => `export const ${k} = _mod[${JSON.stringify(k)}];`).join('\n')}
`;
  return esbuild.build({
    stdin: {
      contents: entryContents,
      resolveDir: rootDir,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    outfile: outFile,
    plugins: externals.length > 0 ? [esmExternalShimPlugin(externals)] : [],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });
}

async function main() {
  // React 19 production ESM wrappers
  await buildCjsReexportBundle('react', path.join(libsDir, 'react.mjs'));
  await buildCjsReexportBundle('react/jsx-runtime', path.join(libsDir, 'react-jsx-runtime.mjs'), ['react']);
  await buildCjsReexportBundle('react/jsx-dev-runtime', path.join(libsDir, 'react-jsx-dev-runtime.mjs'), ['react']);
  await buildCjsReexportBundle('react-dom', path.join(libsDir, 'react-dom.mjs'), ['react']);
  await buildCjsReexportBundle('react-dom/client', path.join(libsDir, 'react-dom-client.mjs'), ['react', 'react-dom']);

  // Pure ESM libraries sharing the exact same React / Three instance via importmap
  await esbuild.build({
    entryPoints: ['three'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    outfile: path.join(libsDir, 'three.mjs'),
  });

  await esbuild.build({
    entryPoints: ['three/examples/jsm/controls/OrbitControls.js'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    outfile: path.join(threeAddonsDir, 'controls/OrbitControls.js'),
    plugins: [exactExternalPlugin(['three'])],
  });

  await esbuild.build({
    entryPoints: ['three/examples/jsm/loaders/GLTFLoader.js'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    outfile: path.join(threeAddonsDir, 'loaders/GLTFLoader.js'),
    plugins: [exactExternalPlugin(['three'])],
  });

  await esbuild.build({
    entryPoints: ['lucide-react'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    outfile: path.join(libsDir, 'lucide-react.mjs'),
    plugins: [exactExternalPlugin(['react'])],
  });

  await esbuild.build({
    entryPoints: ['motion/react'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    outfile: path.join(libsDir, 'motion-react.mjs'),
    plugins: [exactExternalPlugin(['react', 'react-dom', 'react/jsx-runtime'])],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  // 3. Generate SVG + real PNG PWA/Android icons
  const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="112" fill="#0B0F14"/>
  <rect x="24" y="24" width="464" height="464" rx="96" fill="none" stroke="#1E293B" stroke-width="6"/>
  <path d="M196 156L368 256L196 356V156Z" fill="#22C55E"/>
</svg>`;
  fs.writeFileSync(path.join(publicDir, 'icon.svg'), iconSvg, 'utf8');

  writePngIcon(path.join(publicDir, 'pwa-192x192.png'), 192, false);
  writePngIcon(path.join(publicDir, 'pwa-512x512.png'), 512, false);
  writePngIcon(path.join(publicDir, 'pwa-maskable-512x512.png'), 512, true);
  writePngIcon(path.join(publicDir, 'apple-touch-icon.png'), 180, false);

  console.log('[prepare-vendor] Offline vendor bundles & icons ready.');
}

// Pure-Node PNG encoder for crisp Game Runner play-glyph icons
function writePngIcon(outPath, size, maskable) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const bg = [11, 15, 20, 255]; // #0B0F14
  const border = [30, 41, 59, 255]; // #1E293B
  const accent = [34, 197, 94, 255]; // #22C55E

  const scale = maskable ? 0.68 : 0.88;
  const cx = size / 2;
  const cy = size / 2;
  const triSize = size * 0.28 * scale;

  // Play triangle vertices centered visually slightly right
  const ax = cx - triSize * 0.55;
  const ay = cy - triSize * 0.95;
  const bx = cx + triSize * 1.05;
  const by = cy;
  const dx = cx - triSize * 0.55;
  const dy = cy + triSize * 0.95;

  function pointInTriangle(px, py) {
    const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
    const d2 = (px - dx) * (by - dy) - (bx - dx) * (py - dy);
    const d3 = (px - ax) * (dy - ay) - (dx - ax) * (py - ay);
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(hasNeg && hasPos);
  }

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      let color = bg;
      if (!maskable && (x < 4 || x >= size - 4 || y < 4 || y >= size - 4)) {
        color = border;
      }
      if (pointInTriangle(x + 0.5, y + 0.5)) {
        color = accent;
      }
      raw[idx] = color[0];
      raw[idx + 1] = color[1];
      raw[idx + 2] = color[2];
      raw[idx + 3] = color[3];
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const png = Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(outPath, png);
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const crc = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crc >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
