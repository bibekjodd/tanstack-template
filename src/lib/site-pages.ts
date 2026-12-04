// The site's pages, read from the router's own route list, so the sitemap always matches the routes.
import { getRouter } from '@/router';
import { SITE } from './seo';

const isHidden = (path: string) =>
  SITE.hidden.some((hidden) => {
    const base = hidden.replace(/\/+$/, '') || '/';
    return base === '/' ? path === '/' : path === base || path.startsWith(`${base}/`);
  });

export const sitePages = (): string[] => {
  const paths = new Set<string>();
  for (const route of Object.values(getRouter().routesById)) {
    const path = route.fullPath.replace(/\/+$/, '') || '/';
    // Pages with a parameter have no single address; a path ending like a file is a server route.
    if (/[$*]/.test(path) || /\.[a-z0-9]{1,5}$/i.test(path)) continue;
    if (!route.options.component) continue;
    if (isHidden(path)) continue;
    paths.add(path);
  }
  return [...paths].sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
};
