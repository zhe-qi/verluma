import 'streamdown/styles.css'

import { Streamdown } from 'streamdown'

export default function MessageMarkdown({
  text,
  streaming,
}: {
  readonly text: string
  readonly streaming: boolean
}) {
  return (
    <Streamdown
      dir="auto"
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      controls={false}
      skipHtml
      disallowedElements={['img']}
      components={{ a: ({ children }) => <span className="underline">{children}</span> }}
      className="min-w-0 wrap-anywhere [&_pre]:max-w-full [&_pre]:overflow-x-auto"
    >
      {text}
    </Streamdown>
  )
}
