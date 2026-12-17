import { createHighlighterCoreSync } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import langBash from 'shiki/langs/bash.mjs';
import langSql from 'shiki/langs/sql.mjs';
import langTsx from 'shiki/langs/tsx.mjs';
import langTs from 'shiki/langs/typescript.mjs';
import themeDark from 'shiki/themes/vitesse-dark.mjs';
import themeLight from 'shiki/themes/vitesse-light.mjs';

export type SupportedLang = 'typescript' | 'tsx' | 'bash' | 'sql';

export interface HighlightToken {
  readonly content: string;
  readonly lightColor: string;
  readonly darkColor: string;
  readonly fontStyle?: number;
}

export interface HighlightedLine {
  readonly lineNumber: number;
  readonly tokens: readonly HighlightToken[];
}

/**
 * 同步、零 WASM 的 Shiki 高亮单例（纯 JS 正则引擎）：
 * - SSR 与客户端水合输出完全一致，杜绝 Hydration Mismatch 与首屏闪白；
 * - 一次计算双主题色值，通过 CSS 自定义属性在亮/暗模式间零开销切换。
 */
const highlighter = createHighlighterCoreSync({
  themes: [themeLight, themeDark],
  langs: [langTs, langTsx, langBash, langSql],
  engine: createJavaScriptRegexEngine(),
});

const tokenCache = new Map<string, readonly HighlightedLine[]>();

export function highlightLines(code: string, lang: SupportedLang): readonly HighlightedLine[] {
  const cacheKey = `${lang}::${code}`;
  const cached = tokenCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const highlighted = highlighter.codeToTokensWithThemes(code, {
    lang,
    themes: { light: 'vitesse-light', dark: 'vitesse-dark' },
  });

  const lines: HighlightedLine[] = highlighted.map((line, lineIdx) => ({
    lineNumber: lineIdx + 1,
    tokens: line.map(({ content, variants }) => ({
      content,
      lightColor: variants.light.color ?? '#393a34',
      darkColor: variants.dark.color ?? '#dbd7ca',
      fontStyle: variants.light.fontStyle,
    })),
  }));

  tokenCache.set(cacheKey, lines);
  return lines;
}
