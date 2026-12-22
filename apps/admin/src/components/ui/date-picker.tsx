import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { format } from 'date-fns'
import { CalendarIcon } from 'lucide-react'
import { useState, type ComponentProps } from 'react'

type DatePickerProps = Omit<ComponentProps<typeof Button>, 'value' | 'onChange' | 'children'> & {
  value?: Date
  onChange: (date: Date | undefined) => void
  placeholder?: string
  disabledDates?: ComponentProps<typeof Calendar>['disabled']
}

function DatePicker({
  value,
  onChange,
  placeholder,
  disabledDates,
  className,
  ...props
}: DatePickerProps) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            className={cn(
              'w-full justify-start font-normal tabular-nums',
              !value && 'text-muted-foreground',
              className,
            )}
            {...props}
          />
        }
      >
        <CalendarIcon aria-hidden />
        {value ? format(value, 'yyyy-MM-dd') : (placeholder ?? m.date_picker_placeholder())}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-0">
        <Calendar
          mode="single"
          defaultMonth={value}
          selected={value}
          disabled={disabledDates}
          onSelect={(date) => {
            onChange(date)
            setOpen(false)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

export { DatePicker }
