import { ChartContainer } from '@/components/ui/chart'
import { m } from '@/paraglide/messages.js'
import { Line, LineChart } from 'recharts'

export default function ToolTrendChart({ trend }: { readonly trend: Record<string, unknown>[] }) {
  return (
    <ChartContainer
      aria-label={m.ai_query_dashboard()}
      config={{
        operations: { label: m.ai_tool_field_operations(), color: 'var(--chart-1)' },
        logins: { label: m.ai_tool_field_logins(), color: 'var(--chart-2)' },
      }}
      className="h-24 w-full"
    >
      <LineChart data={trend}>
        <Line
          dataKey="operations"
          stroke="var(--color-operations)"
          dot={false}
          isAnimationActive={false}
        />
        <Line dataKey="logins" stroke="var(--color-logins)" dot={false} isAnimationActive={false} />
      </LineChart>
    </ChartContainer>
  )
}
