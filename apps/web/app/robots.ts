import type { MetadataRoute } from 'next';

// Crawl policy: the marketing surface and docs are open; the authed app
// chrome (dashboard/admin/cli-auth) is pointless to index and noisy in SERPs.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/dashboard', '/admin', '/_admin', '/cli-auth'],
      },
    ],
    sitemap: 'https://platinum.dev/sitemap.xml',
  };
}
