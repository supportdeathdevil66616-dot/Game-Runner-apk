import { getAppBasePath, normalizeBasePath, withBasePath } from './basePath';

export interface HtmlTransformOptions {
  basePath?: string;
  importMap?: Record<string, string>;
  replaceModuleScriptsWith?: string[];
  extraCssFiles?: string[];
  tailwindInlineCss?: string | null;
  useTailwindBrowser?: boolean;
}

function isExternalOrSpecialUrl(url: string, basePath: string): boolean {
  const vendorPrefix = withBasePath('vendor/', basePath);
  const gamePrefix = withBasePath('__game__/', basePath);
  return (
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url.startsWith('//') ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url.startsWith('/vendor/') ||
    url.startsWith('/__game__/') ||
    url.startsWith(vendorPrefix) ||
    url.startsWith(gamePrefix) ||
    url.startsWith('#')
  );
}

export function rewriteRootRelativeHtmlAttributes(
  html: string,
  basePath = getAppBasePath(),
): string {
  const normBase = normalizeBasePath(basePath);
  return html.replace(
    /\b(src|href)\s*=\s*("([^"]*)"|'([^']*)')/gi,
    (fullMatch, attr: string, _quoted: string, dblVal?: string, sglVal?: string) => {
      const rawUrl = dblVal ?? sglVal ?? '';
      if (!rawUrl.startsWith('/') || isExternalOrSpecialUrl(rawUrl, normBase)) {
        return fullMatch;
      }
      const relativeUrl = `.${rawUrl}`;
      return `${attr}="${relativeUrl}"`;
    },
  );
}

const BOOT_SHIM_SCRIPT = `<script>
window.global = window.global || window;
window.process = window.process || { env: { NODE_ENV: "production" } };
window.tailwind = window.tailwind || {};
(function () {
  if (window.parent && window.parent !== window) {
    var report = function (msg) {
      try {
        window.parent.postMessage({ type: "GAME_RUNNER_BOOT_ERROR", message: String(msg || "Erro desconhecido") }, window.location.origin);
      } catch (e) {}
    };
    window.addEventListener("error", function (ev) {
      if (ev && ev.error) {
        report(ev.error.message || ev.message || ev.error);
      } else if (ev && ev.target && (ev.target.tagName === "SCRIPT" || ev.target.tagName === "LINK")) {
        var src = ev.target.src || ev.target.href || "";
        if (src) report("Falha ao carregar recurso: " + src);
      }
    }, true);
    window.addEventListener("unhandledrejection", function (ev) {
      var r = ev && ev.reason;
      report(r && r.message ? r.message : r);
    });
  }
})();
</script>`;

export function transformEntryHtml(
  originalHtml: string,
  options: HtmlTransformOptions = {},
): string {
  const basePath = normalizeBasePath(options.basePath ?? getAppBasePath());
  const vendorPrefix = withBasePath('vendor/', basePath);
  const tailwindVendorUrl = withBasePath('vendor/tailwindcss-browser.js', basePath);

  let html = rewriteRootRelativeHtmlAttributes(originalHtml, basePath);

  // Strip or fix <base href="/"> tags so relative URLs stay scoped inside /__game__/<id>/
  html = html.replace(/<base\b[^>]*href=["'][^"']*["'][^>]*>/gi, '');

  // Strip Vite client script if present in source HTML
  html = html.replace(/<script\b[^>]*src=["']\.?\/?@vite\/client["'][^>]*>\s*<\/script>/gi, '');

  // Replace online Tailwind CDN with our bundled offline Tailwind browser runtime
  html = html.replace(
    /<script\b[^>]*src=["']https?:\/\/cdn\.tailwindcss\.com[^"']*["'][^>]*>\s*<\/script>/gi,
    `<script src="${tailwindVendorUrl}"></script>`,
  );

  // If source-build compiled scripts are replacing original entry module/TSX scripts:
  if (options.replaceModuleScriptsWith && options.replaceModuleScriptsWith.length > 0) {
    html = html.replace(
      /<script\b([^>]*)src=["']([^"']+\.(?:tsx?|jsx|mts|mjs|js))["'][^>]*>\s*<\/script>/gi,
      (tag, attrs: string, src: string) => {
        if (
          /^(?:https?:)?\/\//i.test(src) ||
          src.startsWith('/vendor/') ||
          src.startsWith(vendorPrefix)
        ) {
          return tag;
        }
        const isModule = /\btype\s*=\s*(?:"module"|'module'|module)\b/i.test(attrs);
        const isSourceTs = /\.(?:tsx?|jsx|mts)$/i.test(src);
        if (isModule || isSourceTs) {
          return '';
        }
        // Keep classic non-module vendor scripts (e.g. ./phaser.min.js, ./ammo.js)
        return tag;
      },
    );
  }

  // Merge or inject importmap before any module script (local/offline map takes precedence over external CDNs)
  if (options.importMap && Object.keys(options.importMap).length > 0) {
    let existingImports: Record<string, string> = {};
    html = html.replace(
      /<script\b[^>]*type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi,
      (_m, body: string) => {
        try {
          const parsed = JSON.parse(body) as { imports?: Record<string, string> };
          if (parsed.imports) {
            existingImports = { ...existingImports, ...parsed.imports };
          }
        } catch {
          // ignore malformed existing importmap
        }
        return '';
      },
    );

    const filteredExisting: Record<string, string> = {};
    const localKeys = Object.keys(options.importMap);
    for (const [key, val] of Object.entries(existingImports)) {
      if (key.endsWith('/')) {
        const coveredLocally = localKeys.some(
          (lk) => lk === key.slice(0, -1) || lk.startsWith(key),
        );
        if (coveredLocally) continue;
      }
      filteredExisting[key] = val;
    }

    const mergedMap = {
      imports: {
        ...filteredExisting,
        ...options.importMap,
      },
    };
    const importMapTag = `<script type="importmap">\n${JSON.stringify(mergedMap, null, 2)}\n</script>`;
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${importMapTag}`);
    } else {
      html = `${importMapTag}\n${html}`;
    }
  }

  // Inject runtime shims (process/global/boot error listener) before module scripts
  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${BOOT_SHIM_SCRIPT}`);
  } else {
    html = `${BOOT_SHIM_SCRIPT}\n${html}`;
  }

  // Inject offline Tailwind v4 browser runtime + CSS if project uses Tailwind
  const headAdditions: string[] = [];
  if (options.useTailwindBrowser) {
    if (!html.includes(tailwindVendorUrl) && !html.includes('/vendor/tailwindcss-browser.js')) {
      headAdditions.push(`<script src="${tailwindVendorUrl}"></script>`);
    }
    headAdditions.push(
      `<style type="text/tailwindcss">\n${options.tailwindInlineCss ?? ''}\n</style>`,
    );
  } else if (options.tailwindInlineCss && options.tailwindInlineCss.trim().length > 0) {
    headAdditions.push(`<style type="text/tailwindcss">\n${options.tailwindInlineCss}\n</style>`);
  }
  if (options.extraCssFiles) {
    for (const cssFile of options.extraCssFiles) {
      headAdditions.push(`<link rel="stylesheet" href="./${cssFile.replace(/^\.?\//, '')}" />`);
    }
  }

  if (headAdditions.length > 0) {
    const snippet = headAdditions.join('\n');
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `${snippet}\n</head>`);
    } else {
      html = `${snippet}\n${html}`;
    }
  }

  // Ensure mobile viewport covers notches cleanly
  if (!/<meta[^>]*name=["']viewport["']/i.test(html)) {
    const vp = '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />';
    html = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${vp}`)
      : `${vp}\n${html}`;
  }

  // Append compiled module scripts cleanly before </body>
  if (options.replaceModuleScriptsWith && options.replaceModuleScriptsWith.length > 0) {
    const scriptTags = options.replaceModuleScriptsWith
      .map((s) => `<script type="module" src="./${s.replace(/^\.?\//, '')}"></script>`)
      .join('\n');
    if (/<\/body>/i.test(html)) {
      html = html.replace(/<\/body>/i, `${scriptTags}\n</body>`);
    } else {
      html = `${html}\n${scriptTags}`;
    }
  }

  return html;
}
