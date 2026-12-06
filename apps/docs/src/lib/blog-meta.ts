export type BlogGroup = 'official' | 'matt-pocock';

export interface BlogArticleMeta {
  slug: string;
  group: BlogGroup;
  topic: 'AI 开发实践' | '全栈架构与类型系统';
  author: string;
  sourceSite: 'AI Hero' | 'Total TypeScript' | 'Anthropic Engineering' | 'OpenAI Engineering';
  sourceTitle: string;
  sourceUrl: string;
  verlumaRelation: string;
  readingTime: string;
}

export const BLOG_ARTICLE_META: Record<string, BlogArticleMeta> = {
  'harness-engineering': {
    slug: 'harness-engineering',
    group: 'official',
    topic: 'AI 开发实践',
    author: 'OpenAI Engineering',
    sourceSite: 'OpenAI Engineering',
    sourceTitle: 'Harness engineering: leveraging Codex in an agent-first world',
    sourceUrl: 'https://openai.com/index/harness-engineering/',
    verlumaRelation: '对应 Verluma oxlint 自定义规则、registry-plugin、Squawk 与 gitleaks 护栏底座',
    readingTime: '5 分钟阅读',
  },
  'building-effective-agents': {
    slug: 'building-effective-agents',
    group: 'official',
    topic: '全栈架构与类型系统',
    author: 'Anthropic Engineering',
    sourceSite: 'Anthropic Engineering',
    sourceTitle: 'Building effective agents',
    sourceUrl: 'https://www.anthropic.com/research/building-effective-agents',
    verlumaRelation: '对应 Verluma Effect v4 + Hatchet 确定性工作流与 AI 助手只读/待审批边界',
    readingTime: '5 分钟阅读',
  },
  'effective-context-engineering': {
    slug: 'effective-context-engineering',
    group: 'official',
    topic: 'AI 开发实践',
    author: 'Anthropic Engineering',
    sourceSite: 'Anthropic Engineering',
    sourceTitle: 'Effective context engineering for AI agents',
    sourceUrl: 'https://www.anthropic.com/research/effective-context-engineering-for-ai-agents',
    verlumaRelation: '对应 Verluma AGENTS.md 精简索引、Skills 按需加载与 Wide Events 摘要',
    readingTime: '5 分钟阅读',
  },
  'writing-tools-for-agents': {
    slug: 'writing-tools-for-agents',
    group: 'official',
    topic: '全栈架构与类型系统',
    author: 'Anthropic Engineering',
    sourceSite: 'Anthropic Engineering',
    sourceTitle: 'Writing tools for agents',
    sourceUrl: 'https://www.anthropic.com/research/writing-tools-for-agents',
    verlumaRelation: '对应 Verluma Zod v4 契约、ERROR_CATALOG 语义错误与 MCP / AI 能力注册表',
    readingTime: '4 分钟阅读',
  },
  'a-complete-guide-to-agents-md': {
    slug: 'a-complete-guide-to-agents-md',
    group: 'matt-pocock',
    topic: 'AI 开发实践',
    author: 'Matt Pocock',
    sourceSite: 'AI Hero',
    sourceTitle: 'A Complete Guide To AGENTS.md',
    sourceUrl: 'https://www.aihero.dev/a-complete-guide-to-agents-md',
    verlumaRelation: '对应 Verluma 根目录 AGENTS.md < 150 行预算与 .agents/skills/ 渐进式披露',
    readingTime: '5 分钟阅读',
  },
  'never-run-claude-init': {
    slug: 'never-run-claude-init',
    group: 'matt-pocock',
    topic: 'AI 开发实践',
    author: 'Matt Pocock',
    sourceSite: 'AI Hero',
    sourceTitle: 'Never Run Claude /init',
    sourceUrl: 'https://www.aihero.dev/never-run-claude-init',
    verlumaRelation: '对应 Verluma「文档管边界、oxlint 管机械规则」的护栏分层',
    readingTime: '4 分钟阅读',
  },
  'tracer-bullets': {
    slug: 'tracer-bullets',
    group: 'matt-pocock',
    topic: 'AI 开发实践',
    author: 'Matt Pocock',
    sourceSite: 'AI Hero',
    sourceTitle: 'Tracer Bullets',
    sourceUrl: 'https://www.aihero.dev/tracer-bullets',
    verlumaRelation: '对应 Verluma FCIS 四文件垂直切片与 new-vertical-slice 工作流',
    readingTime: '5 分钟阅读',
  },
  'when-should-you-use-zod': {
    slug: 'when-should-you-use-zod',
    group: 'matt-pocock',
    topic: '全栈架构与类型系统',
    author: 'Matt Pocock',
    sourceSite: 'Total TypeScript',
    sourceTitle: 'When Should You Use Zod?',
    sourceUrl: 'https://www.totaltypescript.com/when-should-you-use-zod',
    verlumaRelation: '对应 Verluma libs/contract Zod v4 契约边界与内部纯类型流转',
    readingTime: '4 分钟阅读',
  },
  'discriminated-unions-are-a-devs-best-friend': {
    slug: 'discriminated-unions-are-a-devs-best-friend',
    group: 'matt-pocock',
    topic: '全栈架构与类型系统',
    author: 'Matt Pocock',
    sourceSite: 'Total TypeScript',
    sourceTitle: "Discriminated Unions Are A Dev's Best Friend",
    sourceUrl: 'https://www.totaltypescript.com/discriminated-unions-are-a-devs-best-friend',
    verlumaRelation: '对应 Verluma 语义化 DU、ts-pattern .exhaustive() 与 no-discriminant-if-chain',
    readingTime: '4 分钟阅读',
  },
};

export const BLOG_SLUGS_ORDER = [
  'harness-engineering',
  'building-effective-agents',
  'effective-context-engineering',
  'writing-tools-for-agents',
  'a-complete-guide-to-agents-md',
  'never-run-claude-init',
  'tracer-bullets',
  'when-should-you-use-zod',
  'discriminated-unions-are-a-devs-best-friend',
] as const;
