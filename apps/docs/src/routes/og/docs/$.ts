import { createFileRoute } from '@tanstack/react-router';
import { generateOGImage } from 'fumadocs-ui/og/takumi';
import { source } from '@/lib/source';
import { appName } from '@/lib/shared';

export const Route = createFileRoute('/og/docs/$')({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const slugs = (params._splat?.split('/') ?? []).filter((v) => v.length > 0).slice(0, -1);
        const page = source.getPage(slugs);
        if (!page) {
          return new Response(undefined, { status: 404 });
        }

        const { default: chineseFont } = await import('@/assets/og-sc.woff2?inline');
        return generateOGImage({
          title: page.data.title,
          description: page.data.description,
          site: appName,
          fonts: [chineseFont],
          format: 'webp',
        });
      },
    },
  },
});
