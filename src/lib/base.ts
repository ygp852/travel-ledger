/**
 * Base path helper so the app works identically at root `/` and under subpath `/travel/`.
 */
const RAW_BASE = import.meta.env.BASE_URL || '/';
export const BASE_PREFIX = RAW_BASE.replace(/\/+$/, '');

export function apiUrl(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  return `${BASE_PREFIX}${clean}`;
}

export function appPath(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  if (clean === '/') {
    return BASE_PREFIX ? `${BASE_PREFIX}/` : '/';
  }
  return `${BASE_PREFIX}${clean}`;
}

export function stripBasePath(pathname: string): string {
  if (BASE_PREFIX && pathname.startsWith(BASE_PREFIX)) {
    const rest = pathname.slice(BASE_PREFIX.length);
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
  return pathname;
}
