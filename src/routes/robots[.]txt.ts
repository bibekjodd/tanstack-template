import { absolute, SITE } from '@/lib/seo';
import { createFileRoute } from '@tanstack/react-router';

// Paths to keep out of search go in SITE.hidden (src/lib/seo.ts), never here.
export const Route = createFileRoute('/robots.txt')({
  server: {
    handlers: {
      GET: () => {
        const lines = [
          'User-agent: *',
          'Allow: /',
          ...SITE.hidden.map((path) => `Disallow: ${path}`),
          '',
          `Sitemap: ${absolute('/sitemap.xml')}`,
          ''
        ];
        return new Response(lines.join('\n'), {
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'public, max-age=3600'
          }
        });
      }
    }
  }
});
