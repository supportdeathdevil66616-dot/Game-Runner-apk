export function normalizeBasePath(rawBase?: string | null): string {
  if (!rawBase) return '/';
  const trimmed = rawBase.trim();
  if (!trimmed || trimmed === '/' || trimmed === '.' || trimmed === './') {
    return '/';
  }
  const withoutLeadingDots = trimmed.replace(/^\.+/, '');
  const withLeading = withoutLeadingDots.startsWith('/')
    ? withoutLeadingDots
    : `/${withoutLeadingDots}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

export function getAppBasePath(): string {
  const swScope = (globalThis as { registration?: { scope?: string } }).registration?.scope;
  if (typeof swScope === 'string' && swScope.length > 0) {
    try {
      return normalizeBasePath(new URL(swScope).pathname);
    } catch {
      // ignore malformed scope URL
    }
  }

  const metaEnv =
    typeof import.meta !== 'undefined'
      ? (import.meta as { env?: { BASE_URL?: string } }).env
      : undefined;
  if (metaEnv?.BASE_URL) {
    return normalizeBasePath(metaEnv.BASE_URL);
  }

  return '/';
}

export function withBasePath(relOrRootPath: string, basePath = getAppBasePath()): string {
  const normBase = normalizeBasePath(basePath);
  const clean = relOrRootPath.replace(/^\/+/, '');
  return `${normBase}${clean}`;
}
