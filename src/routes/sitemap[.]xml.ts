import { absolute } from '@/lib/seo';
import { sitePages } from '@/lib/site-pages';
import { createFileRoute } from '@tanstack/react-router';

// Built from the routes on every request: never list pages by hand here.
export const Route = createFileRoute('/sitemap.xml')({
  server: {
    handlers: {
      GET: () => {
        const urls = sitePages()
          .map((path) => `  <url><loc>${absolute(path)}</loc></url>`)
          .join('\n');
        const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
        return new Response(body, {
          headers: {
            'content-type': 'application/xml; charset=utf-8',
            'cache-control': 'public, max-age=3600'
          }
        });
      }
    }
  }
});
