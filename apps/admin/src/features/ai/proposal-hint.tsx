import { Button } from '@/components/ui/button'
import { orpcClient } from '@/lib/orpc'
import { useMutation } from '@tanstack/react-query'

export function ProposalHint({ id }: { id: string }) {
  const hint = useMutation({
    mutationFn: () => orpcClient.ai.explainProposal({ id }),
    retry: false,
  })
  if (hint.isError) {
    return <p>暂时无法获取建议。已提交的操作不受影响，请以回执为准。</p>
  }
  if (hint.data) {
    return <p>{hint.data.hint}</p>
  }
  return (
    <Button variant="outline" disabled={hint.isPending} onClick={() => hint.mutate()}>
      {hint.isPending ? '正在核对…' : '请助手建议下一步（限一次）'}
    </Button>
  )
}
