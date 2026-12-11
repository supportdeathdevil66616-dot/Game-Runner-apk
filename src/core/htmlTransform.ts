export interface HtmlTransformOptions {
  importMap?: Record<string, string>;
  replaceModuleScriptsWith?: string[];
  extraCssFiles?: string[];
  tailwindInlineCss?: string | null;
  useTailwindBrowser?: boolean;
}

function isExternalOrSpecialUrl(url: string): boolean {
  return (
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url.startsWith('//') ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url.startsWith('/vendor/') ||
    url.startsWith('/__game__/') ||
    url.startsWith('#')
  );
}

export function rewriteRootRelativeHtmlAttributes(html: string): string {
  return html.replace(
    /\b(src|href)\s*=\s*("([^"]*)"|'([^']*)')/gi,
    (fullMatch, attr: string, _quoted: string, dblVal?: string, sglVal?: string) => {
      const rawUrl = dblVal ?? sglVal ?? '';
      if (!rawUrl.startsWith('/') || isExternalOrSpecialUrl(rawUrl)) {
        return fullMatch;
      }
      const relativeUrl = `.${rawUrl}`;
      return `${attr}="${relativeUrl}"`;
    },
  );
}

export function transformEntryHtml(
  originalHtml: string,
  options: HtmlTransformOptions = {},
): string {
  let html = rewriteRootRelativeHtmlAttributes(originalHtml);

  // Strip Vite client script if present in source HTML
  html = html.replace(/<script\b[^>]*src=["']\.?\/?@vite\/client["'][^>]*>\s*<\/script>/gi, '');

  // If source-build compiled scripts are replacing original TS/TSX <script> tags:
  if (options.replaceModuleScriptsWith && options.replaceModuleScriptsWith.length > 0) {
    html = html.replace(
      /<script\b[^>]*src=["'][^"']*\.(?:tsx?|jsx|mts|mjs|js)["'][^>]*>\s*<\/script>/gi,
      (tag) => {
        // Keep external CDN scripts untouched
        if (/src=["'](?:https?:)?\/\//i.test(tag)) return tag;
        return '';
      },
    );
  }

  // Merge or inject importmap before any module script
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

    const mergedMap = {
      imports: {
        ...options.importMap,
        ...existingImports,
      },
    };
    const importMapTag = `<script type="importmap">\n${JSON.stringify(mergedMap, null, 2)}\n</script>`;
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${importMapTag}`);
    } else {
      html = `${importMapTag}\n${html}`;
    }
  }

  // Inject offline Tailwind v4 browser runtime + CSS if project uses Tailwind
  const headAdditions: string[] = [];
  if (options.useTailwindBrowser) {
    headAdditions.push('<script src="/vendor/tailwindcss-browser.js"></script>');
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
