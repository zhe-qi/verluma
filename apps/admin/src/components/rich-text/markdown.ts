import { Extension } from '@tiptap/core'
import { Markdown } from '@tiptap/markdown'
import { StarterKit } from '@tiptap/starter-kit'

export function isRichTextLinkAllowed(href: string): boolean {
  const url = URL.parse(href, window.location.href)
  return url?.protocol === 'https:' || url?.protocol === 'http:' || url?.protocol === 'mailto:'
}

// 旧公告里的图片和表格保留为可读的 Markdown 源文，避免编辑时丢失内容。
const imageAsText = Extension.create({
  name: 'markdownImageAsText',
  markdownTokenName: 'image',
  parseMarkdown: (token, helpers) => helpers.createTextNode(token.raw ?? ''),
})

const tableAsText = Extension.create({
  name: 'markdownTableAsText',
  markdownTokenName: 'table',
  parseMarkdown: (token, helpers) =>
    helpers.createNode('codeBlock', undefined, [
      helpers.createTextNode(token.raw?.trimEnd() ?? ''),
    ]),
})

export const richTextExtensions = [
  StarterKit.configure({
    underline: false,
    trailingNode: false,
    link: {
      defaultProtocol: 'https',
      openOnClick: false,
      enableClickSelection: true,
      isAllowedUri: isRichTextLinkAllowed,
    },
  }),
  Markdown.configure({ markedOptions: { gfm: true, breaks: true } }),
  imageAsText,
  tableAsText,
]
