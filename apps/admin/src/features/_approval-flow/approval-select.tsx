import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

interface ApprovalSelectProps {
  id: string
  items: { value: string; label: string }[]
  placeholder?: string
  name?: string
  value?: string | null
  defaultValue?: string
  disabled?: boolean
  required?: boolean
  onChange?: (value: string) => void
}

export function ApprovalSelect({
  id,
  items,
  placeholder,
  onChange,
  ...props
}: ApprovalSelectProps) {
  return (
    <Select<string>
      {...props}
      items={items}
      onValueChange={(value) => {
        if (value !== null) {
          onChange?.(value)
        }
      }}
    >
      <SelectTrigger id={id} className="w-full min-w-0">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {items.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
