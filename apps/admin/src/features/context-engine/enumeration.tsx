import { Button } from '@/components/ui/button'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { m } from '@/paraglide/messages.js'
import { useState } from 'react'

import {
  ContextAssessmentInputSchema,
  type ContextAssessment,
  type ContextEvidence,
} from '@verluma/contract'

const schema = ContextAssessmentInputSchema.shape.selection.unwrap()
const modes: Record<NonNullable<ContextAssessment['enumeration']>['duplicates'], () => string> = {
  distinct: m.context_engine_enumeration_distinct,
  rows: m.context_engine_enumeration_rows,
}

export const enumerationDefaults = {
  enumerationColumn: '',
  enumerationWhere: '',
  enumerationEquals: '',
  duplicates: 'distinct',
}

export function prepareEnumeration(draft: typeof enumerationDefaults) {
  const {
    enumerationColumn: column,
    enumerationWhere: where,
    enumerationEquals: equals,
    duplicates,
  } = draft
  if (!column && !where && !equals) {
    return undefined
  }
  const parsed = schema.safeParse({
    column,
    duplicates,
    ...(where || equals ? { filter: { column: where, equals } } : {}),
  })
  return parsed.success ? parsed.data : m.context_engine_enumeration_invalid()
}

export function EnumerationFields({
  form,
  changed,
  disabled,
}: {
  form: unknown
  changed: () => void
  disabled: boolean
}) {
  const fields = [
    ['enumerationColumn', m.context_engine_enumeration_column],
    ['enumerationWhere', m.context_engine_assess_filter_column],
    ['enumerationEquals', m.context_engine_assess_equals],
  ] as const
  return (
    <div className="bg-muted/40 grid min-w-0 gap-3 rounded-lg p-3 @sm:grid-cols-2 @2xl:grid-cols-3">
      {fields.map(([name, label]) => (
        <FormField
          key={name}
          form={form}
          name={name}
          render={({ field }) => (
            <FormItem className="min-w-0">
              <FormLabel className="leading-snug">{label()}</FormLabel>
              <FormControl>
                <Input
                  value={field.state.value}
                  className="tabular-nums"
                  spellCheck={false}
                  onChange={(event) => field.handleChange(event.target.value)}
                  onBlur={field.handleBlur}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ))}
      <FormField
        form={form}
        name="duplicates"
        render={({ field }) => (
          <RadioGroup
            aria-label={m.context_engine_assess_enumerate()}
            className="col-span-full flex flex-wrap gap-x-5 gap-y-3"
            value={field.state.value}
            disabled={disabled}
            onValueChange={(value) => {
              changed()
              field.handleChange(schema.shape.duplicates.parse(value))
            }}
          >
            {Object.entries(modes).map(([mode, label]) => (
              <Label key={mode} className="leading-snug">
                <RadioGroupItem value={mode} />
                {label()}
              </Label>
            ))}
          </RadioGroup>
        )}
      />
      <p className="text-muted-foreground col-span-full text-xs leading-relaxed">
        {m.context_engine_enumeration_hint()}
      </p>
    </div>
  )
}

interface ReadSource {
  busy: boolean
  open: (item: ContextEvidence) => void
}

type Item = NonNullable<ContextAssessment['enumeration']>['items'][number]

// 同一个值可能命中很多行。逐批展示定位，打开时仍走原有的权限和修订复核。
function EnumerationItem({
  item,
  sources,
  open,
  busy,
}: ReadSource & { item: Item; sources: Map<string, ContextEvidence> }) {
  const [limit, setLimit] = useState(3)
  return (
    <li className="grid min-w-0 gap-1 border-t pt-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 font-medium whitespace-pre-wrap">{item.value}</span>
        {item.locations.length > 1 && (
          <span className="text-muted-foreground text-xs">
            {m.context_engine_enumeration_occurrences({ count: item.locations.length })}
          </span>
        )}
      </div>
      <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
        {item.locations.slice(0, limit).map(({ evidenceId, sheet, row, column }, i) => {
          const source = sources.get(evidenceId)
          return (
            <Button
              key={i}
              type="button"
              variant="link"
              size="xs"
              className="h-auto max-w-full min-w-0 shrink py-1 ps-0 text-start wrap-anywhere whitespace-normal"
              disabled={busy || !source}
              onClick={() => source && open(source)}
            >
              {m.context_engine_enumeration_source({ id: evidenceId, sheet, row, column })}
            </Button>
          )
        })}
        {item.locations.length > limit && (
          <Button type="button" size="xs" variant="outline" onClick={() => setLimit(limit + 16)}>
            {m.context_engine_assess_more()}
          </Button>
        )}
      </div>
    </li>
  )
}

export function EnumerationResult({
  result,
  open,
  busy,
}: ReadSource & { result: ContextAssessment }) {
  const [limit, setLimit] = useState(8)
  if (!result.enumeration) {
    return null
  }
  const { column, filter, duplicates, denominator, matched, items } = result.enumeration
  const sources = new Map(result.evidence.map(({ id, item }) => [id, item]))
  return (
    <section className="bg-muted/40 grid min-w-0 gap-2 rounded-lg p-3 wrap-anywhere tabular-nums">
      <h3 className="text-base font-semibold whitespace-pre-wrap">
        {m.context_engine_enumeration_column()} · {column}
      </h3>
      {filter && (
        <p className="whitespace-pre-wrap">
          {filter.column} = {filter.equals}
        </p>
      )}
      <p className="text-muted-foreground text-xs">{modes[duplicates]()}</p>
      <p>
        {m.context_engine_enumeration_count({ total: denominator, matched, count: items.length })}
      </p>
      {items.length ? (
        <ol className="grid min-w-0 gap-2">
          {items.slice(0, limit).map((item, index) => (
            <EnumerationItem key={index} item={item} sources={sources} open={open} busy={busy} />
          ))}
        </ol>
      ) : (
        <p>{m.context_engine_enumeration_none()}</p>
      )}
      {items.length > limit && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit"
          onClick={() => setLimit(limit + 16)}
        >
          {m.context_engine_assess_more()}
        </Button>
      )}
    </section>
  )
}
