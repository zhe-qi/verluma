import { Button } from '@/components/ui/button'

export function Suggestions({
  items,
  onSelect,
}: {
  readonly items: readonly string[]
  readonly onSelect: (text: string) => void
}) {
  return (
    <div className="flex gap-2 overflow-x-auto overscroll-x-contain py-1">
      {items.map((text) => (
        <Button
          key={text}
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 rounded-full"
          onClick={() => onSelect(text)}
        >
          {text}
        </Button>
      ))}
    </div>
  )
}
