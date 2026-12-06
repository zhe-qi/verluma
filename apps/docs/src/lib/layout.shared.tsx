import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { appLogoUrl, appName, githubUrl } from './shared';

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="inline-flex items-center gap-2 font-semibold tracking-tight">
          <img src={appLogoUrl} alt="" width={26} height={26} className="object-contain" />
          {appName}
        </span>
      ),
    },
    links: [
      { text: '快速开始', url: '/docs/quickstart' },
      { text: '技术专栏', url: '/blog', active: 'nested-url' },
      { text: '产品体验', url: 'https://demo.zheqi.mom', external: true },
      { text: '文档', url: '/docs', active: 'nested-url' },
    ],
    githubUrl,
  };
}
