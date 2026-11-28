import { useLayout } from '@/context/layout-provider'
import { cn } from '@/lib/utils'

type MainProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
  fluid?: boolean
  ref?: React.Ref<HTMLElement>
}

export function Main({ fixed, className, fluid, style, ...props }: MainProps) {
  const { contentPadding } = useLayout()

  return (
    <main
      data-layout={fixed ? 'fixed' : 'auto'}
      style={{
        paddingBlock: contentPadding.vertical,
        paddingInline: contentPadding.horizontal,
        ...style,
      }}
      className={cn(
        // If layout is fixed, make the main container flex and grow
        fixed && 'flex grow flex-col overflow-hidden',

        // If layout is not fluid, set the max-width
        !fluid && '@7xl/content:mx-auto @7xl/content:w-full @7xl/content:max-w-7xl',
        className,
      )}
      {...props}
    />
  )
}
