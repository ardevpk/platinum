import { docs } from '@/.source/server';
import { openapi } from '@/lib/openapi';
import { loader } from 'fumadocs-core/source';

// One unified tree: the markdown guides plus virtual pages generated from the
// live OpenAPI spec (under /docs/api). `page.type` is 'docs' | 'openapi'.
export const source = loader(
  {
    docs: docs.toFumadocsSource(),
    openapi: await openapi.staticSource({
      baseDir: 'api',
      groupBy: 'tag',
      meta: { folderStyle: 'folder' },
    }),
  },
  {
    baseUrl: '/docs',
    plugins: [openapi.loaderPlugin()],
  },
);
