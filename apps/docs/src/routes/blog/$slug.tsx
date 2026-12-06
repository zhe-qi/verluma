import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { useFumadocsLoader } from 'fumadocs-core/source/client';
import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { DocsBody } from 'fumadocs-ui/layouts/docs/page';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { Suspense, use } from 'react';
import { useMDXComponents } from '@/components/mdx';
import { BLOG_ARTICLE_META } from '@/lib/blog-meta';
import { baseOptions } from '@/lib/layout.shared';
import { appName } from '@/lib/shared';
import { blog, blogSource } from '@/lib/source';

const serverLoader = createServerFn({
  method: 'GET',
})
  .validator((slug: string) => slug)
  .handler(async ({ data: slug }) => {
    const page = blogSource.getPage([slug]);
    if (!page) throw notFound();

    return {
      slug,
      path: page.path,
      title: page.data.title,
      description: page.data.description ?? '',
    };
  });

export const Route = createFileRoute('/blog/$slug')({
  component: BlogArticlePage,
  loader: async ({ params }) => {
    const data = await serverLoader({ data: params.slug });
    await blog.getPage(data.path)?.preload();
    return data;
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? [
          { title: `${loaderData.title} — 技术专栏 — ${appName}` },
          { name: 'description', content: loaderData.description },
        ]
      : [],
  }),
});

function ArticleContent({ path }: { path: string }) {
  const page = blog.getPage(path);
  if (!page) throw new Error(`unknown blog page: ${path}`);

  use(page.load());
  const MDX = page.body;

  return (
    <DocsBody>
      <MDX components={useMDXComponents()} />
    </DocsBody>
  );
}

function BlogArticlePage() {
  const { slug, path, title, description } = useFumadocsLoader(Route.useLoaderData());
  const meta = BLOG_ARTICLE_META[slug];

  return (
    <HomeLayout {...baseOptions()}>
      <main className="verluma-home flex-1 bg-fd-background text-fd-foreground antialiased">
        <article className="mx-auto max-w-3xl px-4 py-12 sm:px-6 lg:px-8 lg:py-16">
          <Link
            to="/blog"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-fd-muted-foreground transition-colors hover:text-fd-foreground"
          >
            <ArrowLeft className="size-3.5" />
            <span>返回技术专栏</span>
          </Link>

          <header className="mt-6 border-b border-fd-border/70 pb-8">
            {meta ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-full border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] px-2.5 py-0.5 font-mono text-fd-foreground">
                  {meta.topic}
                </span>
                <span className="rounded-full border border-fd-border/80 bg-fd-card px-2.5 py-0.5 font-mono text-fd-muted-foreground">
                  {meta.sourceSite}
                </span>
                <span className="font-mono text-fd-muted-foreground">{meta.readingTime}</span>
              </div>
            ) : null}

            <h1 className="mt-4 text-3xl font-semibold tracking-tight text-fd-foreground sm:text-4xl">
              {title}
            </h1>

            {description ? (
              <p className="mt-3 text-base leading-relaxed text-fd-muted-foreground">
                {description}
              </p>
            ) : null}

            {meta ? (
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-fd-border/70 bg-fd-card/50 px-4 py-3 text-xs">
                <div className="text-fd-muted-foreground">
                  <span className="font-medium text-fd-foreground">原作者：</span>
                  {meta.author} · <span className="italic">{meta.sourceTitle}</span>
                </div>
                <a
                  href={meta.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-[var(--vl-accent)] hover:underline underline-offset-4"
                >
                  <span>查看英文原文</span>
                  <ExternalLink className="size-3" />
                </a>
              </div>
            ) : null}
          </header>

          <div className="mt-8">
            <Suspense
              fallback={
                <div className="py-12 text-center text-sm text-fd-muted-foreground">
                  正在加载文章内容...
                </div>
              }
            >
              <ArticleContent path={path} />
            </Suspense>
          </div>
        </article>
      </main>
    </HomeLayout>
  );
}
