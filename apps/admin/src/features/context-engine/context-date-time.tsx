import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { m } from '@/paraglide/messages.js'
import { format, isValid, parseISO } from 'date-fns'
import { CalendarDays } from 'lucide-react'
import { useState, type ComponentProps } from 'react'

function digits(count: number) {
  return Array.from({ length: count }, (_, n) => String(n).padStart(2, '0'))
}
const hours = digits(24)
const minutes = digits(60)

function TimePart({
  label,
  choices,
  value,
  change,
}: {
  label: string
  choices: string[]
  value: string
  change: (next: string) => void
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) {
          change(next)
        }
      }}
    >
      <SelectTrigger aria-label={label} className="w-20 tabular-nums">
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} className="max-h-48">
        {choices.map((item) => (
          <SelectItem key={item} value={item}>
            {item}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

type Props = Pick<
  ComponentProps<'input'>,
  'id' | 'aria-describedby' | 'aria-invalid' | 'onBlur'
> & {
  label: string
  value: string
  change: (value: string) => void
}

// 日历只传递年月日。时分独立选择，最终统一由 contextTimestamp 按东八区解释。
export function ContextDateTime({ label, value, change, ...props }: Props) {
  const [open, setOpen] = useState(false)
  const [day, setDay] = useState<Date>()
  const [hour, setHour] = useState('00')
  const [minute, setMinute] = useState('00')
  function toggle(next: boolean) {
    if (next) {
      const parsed = parseISO(value.slice(0, 10) + 'T12:00')
      setDay(isValid(parsed) ? parsed : undefined)
      setHour(hours.includes(value.slice(11, 13)) ? value.slice(11, 13) : '00')
      setMinute(minutes.includes(value.slice(14, 16)) ? value.slice(14, 16) : '00')
    }
    setOpen(next)
  }
  function commit(next: string) {
    change(next)
    setOpen(false)
  }
  return (
    <div className="relative min-w-0">
      <Input
        {...props}
        type="text"
        placeholder="YYYY-MM-DD HH:mm"
        className="pe-9 text-sm tabular-nums"
        maxLength={16}
        spellCheck={false}
        value={value.replace('T', ' ')}
        onChange={(event) => change(event.target.value.replace(' ', 'T'))}
      />
      <Popover open={open} onOpenChange={toggle}>
        <PopoverTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="text-muted-foreground absolute end-0 top-0"
              aria-label={m.context_engine_pick_time({ label })}
            />
          }
        >
          <CalendarDays />
        </PopoverTrigger>
        <PopoverContent
          align="end"
          aria-label={label}
          className="max-h-[min(90dvh,var(--available-height))] w-fit max-w-[95vw] gap-2 overflow-y-auto p-2"
        >
          <Calendar
            mode="single"
            defaultMonth={day}
            selected={day}
            onSelect={setDay}
            className="[--cell-size:2rem]"
          />
          <div className="flex items-center justify-between gap-2 border-t pt-2">
            <TimePart
              label={m.context_engine_hour()}
              value={hour}
              change={setHour}
              choices={hours}
            />
            <span aria-hidden>:</span>
            <TimePart
              label={m.context_engine_minute()}
              value={minute}
              change={setMinute}
              choices={minutes}
            />
            <span className="text-muted-foreground text-xs">UTC+8</span>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="me-auto"
              onClick={() => commit('')}
            >
              {m.context_engine_clear()}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
              {m.common_cancel()}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!day}
              onClick={() => {
                if (day) {
                  commit(format(day, 'yyyy-MM-dd') + 'T' + hour + ':' + minute)
                }
              }}
            >
              {m.common_confirm()}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
