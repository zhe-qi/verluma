import { createGetUrl } from 'fumadocs-core/source';

export const appName = 'Verluma';
export const appLogoUrl = '/logo-mark.png';
export const docsRoute = '/docs';
export const docsImageRoute = '/og/docs';

export const githubUrl = 'https://github.com/zhe-qi/verluma';
export const githubDocsUrl = `${githubUrl}/blob/main/apps/docs/content/docs`;

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, 'image.webp'];

  return { segments, url: getImageUrl(segments, page.locale) };
}
