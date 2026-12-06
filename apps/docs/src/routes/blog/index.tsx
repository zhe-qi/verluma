import { createFileRoute, Link } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { ArrowRight, ExternalLink, Layers } from 'lucide-react';
import { BLOG_ARTICLE_META, BLOG_SLUGS_ORDER } from '@/lib/blog-meta';
import { baseOptions } from '@/lib/layout.shared';
import { appName } from '@/lib/shared';
import { blogSource } from '@/lib/source';

interface BlogListItem {
  slug: string;
  url: string;
  title: string;
  description: string;
}

const getBlogList = createServerFn({ method: 'GET' }).handler(async () => {
  const pages = blogSource.getPages();
  const bySlug = new Map<string, BlogListItem>();

  for (const page of pages) {
    const slug = page.slugs[0];
    if (!slug) continue;
    bySlug.set(slug, {
      slug,
      url: page.url,
      title: page.data.title,
      description: page.data.description ?? '',
    });
  }

  const ordered: BlogListItem[] = [];
  for (const slug of BLOG_SLUGS_ORDER) {
    const item = bySlug.get(slug);
    if (item) ordered.push(item);
  }
  for (const item of bySlug.values()) {
    if (!BLOG_SLUGS_ORDER.includes(item.slug as (typeof BLOG_SLUGS_ORDER)[number])) {
      ordered.push(item);
    }
  }

  return ordered;
});

export const Route = createFileRoute('/blog/')({
  loader: () => getBlogList(),
  head: () => ({
    meta: [
      {
        title: `技术专栏 — ${appName}`,
      },
      {
        name: 'description',
        content: '围绕 AI 辅助开发、全栈工程实践与开源社区经验的思考与精选编译。',
      },
    ],
  }),
  component: BlogIndexPage,
});

function ArticleCard({ article }: { article: BlogListItem }) {
  const meta = BLOG_ARTICLE_META[article.slug];

  return (
    <article className="group relative flex flex-col justify-between rounded-2xl border border-fd-border/70 bg-fd-card/40 p-6 transition-colors hover:border-[var(--vl-accent-border)] hover:bg-fd-card/70">
      <div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {meta ? (
            <>
              <span className="rounded-full border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] px-2.5 py-0.5 font-mono text-fd-foreground">
                {meta.topic}
              </span>
              <span className="rounded-full border border-fd-border/80 bg-fd-background px-2.5 py-0.5 font-mono text-fd-muted-foreground">
                来源：{meta.sourceSite}
              </span>
              <span className="font-mono text-fd-muted-foreground">{meta.readingTime}</span>
            </>
          ) : null}
        </div>

        <h3 className="mt-3.5 text-lg font-semibold tracking-tight text-fd-foreground">
          <Link
            to="/blog/$slug"
            params={{ slug: article.slug }}
            className="transition-colors hover:text-[var(--vl-accent)]"
          >
            {article.title}
          </Link>
        </h3>

        {article.description ? (
          <p className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">
            {article.description}
          </p>
        ) : null}

        {meta ? (
          <p className="mt-3 rounded-lg border border-fd-border/60 bg-fd-background/70 px-3 py-2 text-xs text-fd-muted-foreground">
            <span className="font-medium text-fd-foreground">Verluma 映射：</span>
            {meta.verlumaRelation}
          </p>
        ) : null}
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-fd-border/50 pt-4 text-xs">
        {meta ? (
          <a
            href={meta.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-fd-muted-foreground transition-colors hover:text-fd-foreground"
          >
            <span>
              {meta.author} · 《{meta.sourceTitle}》
            </span>
            <ExternalLink className="size-3" />
          </a>
        ) : (
          <span />
        )}

        <Link
          to="/blog/$slug"
          params={{ slug: article.slug }}
          className="inline-flex items-center gap-1 font-medium text-[var(--vl-accent)] underline-offset-4 hover:underline"
        >
          <span>阅读全文</span>
          <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
        </Link>
      </div>
    </article>
  );
}

function BlogIndexPage() {
  const articles = Route.useLoaderData();
  const officialArticles = articles.filter(
    (item) => BLOG_ARTICLE_META[item.slug]?.group === 'official',
  );
  const mattPocockArticles = articles.filter(
    (item) => BLOG_ARTICLE_META[item.slug]?.group !== 'official',
  );

  return (
    <HomeLayout {...baseOptions()}>
      <main className="verluma-home flex-1 bg-fd-background text-fd-foreground antialiased">
        <div className="mx-auto max-w-5xl px-4 py-12 sm:px-6 lg:px-8 lg:py-16">
          <section>
            <div className="flex flex-col gap-2 border-b border-fd-border/70 pb-5 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <div className="flex items-center gap-2 font-mono text-xs text-[var(--vl-accent)]">
                  <Layers className="size-3.5" />
                  <span>外部精选 · 编译导读</span>
                </div>
                <h2 className="mt-1.5 text-2xl font-semibold tracking-tight text-fd-foreground">
                  Matt Pocock 工程精选
                </h2>
              </div>
              <p className="text-xs text-fd-muted-foreground">
                编译自{' '}
                <a
                  href="https://www.aihero.dev"
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-fd-border underline-offset-4 hover:text-fd-foreground"
                >
                  AI Hero
                </a>{' '}
                与{' '}
                <a
                  href="https://www.totaltypescript.com"
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-fd-border underline-offset-4 hover:text-fd-foreground"
                >
                  Total TypeScript
                </a>
                ，并附 Verluma 对照实践。
              </p>
            </div>

            <div className="mt-6 grid gap-5">
              {mattPocockArticles.map((article) => (
                <ArticleCard key={article.slug} article={article} />
              ))}
            </div>
          </section>

          <section className="mt-16">
            <div className="flex flex-col gap-2 border-b border-fd-border/70 pb-5 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <div className="flex items-center gap-2 font-mono text-xs text-[var(--vl-accent)]">
                  <Layers className="size-3.5" />
                  <span>官方工程实践 · 编译导读</span>
                </div>
                <h2 className="mt-1.5 text-2xl font-semibold tracking-tight text-fd-foreground">
                  Anthropic & OpenAI 工程博客精选
                </h2>
              </div>
              <p className="text-xs text-fd-muted-foreground">
                编译自{' '}
                <a
                  href="https://www.anthropic.com/engineering"
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-fd-border underline-offset-4 hover:text-fd-foreground"
                >
                  Anthropic Engineering
                </a>{' '}
                与{' '}
                <a
                  href="https://openai.com/index/harness-engineering/"
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-fd-border underline-offset-4 hover:text-fd-foreground"
                >
                  OpenAI Engineering
                </a>
                ，并附 Verluma 架构对照。
              </p>
            </div>

            <div className="mt-6 grid gap-5">
              {officialArticles.map((article) => (
                <ArticleCard key={article.slug} article={article} />
              ))}
            </div>
          </section>
        </div>
      </main>
    </HomeLayout>
  );
}
