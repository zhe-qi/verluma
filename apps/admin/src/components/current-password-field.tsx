import { PasswordInput } from '@/components/password-input'
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  type FormFieldProps,
} from '@/components/ui/form'
import { m } from '@/paraglide/messages.js'

export function CurrentPasswordField({ form, name }: Pick<FormFieldProps, 'form' | 'name'>) {
  return (
    <FormField
      form={form}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{m.login_current_password()}</FormLabel>
          <FormControl>
            <PasswordInput
              placeholder={m.login_current_password_prompt()}
              autoComplete="current-password"
              value={field.state.value}
              onChange={(e) => field.handleChange(e.target.value)}
              onBlur={field.handleBlur}
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  )
}
