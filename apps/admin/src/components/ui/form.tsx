import { Label } from '@/components/ui/label'
import { Slot } from '@/components/ui/slot'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import type { AnyFieldApi } from '@tanstack/react-form'
import * as React from 'react'

/**
 * TanStack Form 与 shadcn 风格表单原语的适配层：
 * - `FormField` 负责挂载 `form.Field`，并通过上下文向 `FormItem` 及其子组件暴露字段状态；
 * - `FormItem` 在字段值变化时清除服务端回填的 `onServer` 错误，避免旧错误一直残留；
 * - `FormMessage` 统一从 `field.state.meta.errors` 中提取首条可读错误。
 */

interface FormFieldContextValue {
  readonly field: AnyFieldApi
}

const FormFieldContext = React.createContext<FormFieldContextValue | null>(null)

interface FormFieldHost {
  Field: (props: {
    name: string
    children: (field: AnyFieldApi) => React.ReactNode
  }) => React.ReactNode
}

export interface FormFieldProps {
  /** 由 `useForm` 返回的表单实例，内部按 TanStack Form 字段渲染。 */
  readonly form: unknown
  readonly name: string
  readonly render: (args: { readonly field: AnyFieldApi }) => React.ReactNode
}

export function FormField({ form, name, render }: FormFieldProps) {
  const host = form as FormFieldHost
  return (
    <host.Field name={name}>
      {(field) => (
        <FormFieldContext.Provider value={{ field }}>{render({ field })}</FormFieldContext.Provider>
      )}
    </host.Field>
  )
}

function useFormField(): AnyFieldApi {
  const context = React.useContext(FormFieldContext)
  if (!context) {
    throw new Error('useFormField 必须在 <FormField> 内使用')
  }
  return context.field
}

function readErrorMessage(errors: readonly unknown[]): string | undefined {
  if (errors.length === 0) {
    return undefined
  }
  const [first] = errors
  if (typeof first === 'string') {
    return first.length > 0 ? first : undefined
  }
  if (
    first &&
    typeof first === 'object' &&
    'message' in first &&
    typeof first.message === 'string'
  ) {
    return first.message
  }
  return first === null || first === undefined ? undefined : m.form_validation_failed()
}

function useClearServerError(field: AnyFieldApi): void {
  const value = field.state.value
  const previousValue = React.useRef(value)

  React.useEffect(() => {
    if (Object.is(previousValue.current, value)) {
      return
    }
    previousValue.current = value
    if (field.state.meta.errorMap.onServer === undefined) {
      return
    }
    field.form.setFieldMeta(field.name, (meta) => {
      // 字段尚未注册或已重置时，TanStack Form 可能传入 undefined。
      const current = (meta as typeof meta | undefined) ?? field.state.meta
      return {
        ...current,
        errorMap: { ...current.errorMap, onServer: undefined },
        errorSourceMap: { ...current.errorSourceMap, onServer: undefined },
      }
    })
  }, [field, value])
}

interface FormItemContextValue {
  readonly id: string
}

const FormItemContext = React.createContext<FormItemContextValue | null>(null)

function useFormItem(): FormItemContextValue {
  const context = React.useContext(FormItemContext)
  if (!context) {
    throw new Error('useFormItem 必须在 <FormItem> 内使用')
  }
  return context
}

function FormItem({ className, ...props }: React.ComponentProps<'div'>) {
  const id = React.useId()
  const field = useFormField()
  useClearServerError(field)

  return (
    <FormItemContext.Provider value={{ id }}>
      <div data-slot="form-item" className={cn('grid gap-2', className)} {...props} />
    </FormItemContext.Provider>
  )
}

function FormLabel({ className, ...props }: React.ComponentProps<'label'>) {
  const { id } = useFormItem()
  const field = useFormField()
  const error = readErrorMessage(field.state.meta.errors)

  return (
    <Label
      data-slot="form-label"
      data-error={!!error}
      className={cn('data-[error=true]:text-destructive', className)}
      htmlFor={`${id}-form-item`}
      {...props}
    />
  )
}

function FormControl({ ...props }: React.ComponentProps<typeof Slot>) {
  const { id } = useFormItem()
  const field = useFormField()
  const error = readErrorMessage(field.state.meta.errors)

  return (
    <Slot
      data-slot="form-control"
      id={`${id}-form-item`}
      aria-describedby={
        !error
          ? `${id}-form-item-description`
          : `${id}-form-item-description ${id}-form-item-message`
      }
      aria-invalid={!!error}
      {...props}
    />
  )
}

function FormMessage({ className, ...props }: React.ComponentProps<'p'>) {
  const { id } = useFormItem()
  const field = useFormField()
  const error = readErrorMessage(field.state.meta.errors)
  const body = error ?? props.children

  if (!body) {
    return null
  }

  return (
    <p
      data-slot="form-message"
      id={`${id}-form-item-message`}
      className={cn('text-sm text-destructive', className)}
      {...props}
    >
      {body}
    </p>
  )
}

export { FormControl, FormItem, FormLabel, FormMessage }
