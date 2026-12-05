import { dictQueryOptions } from '@/lib/dict-query'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { type Mutation, useMutation, useMutationState, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { type DictItem, type ListDictItemsOutput } from '@verluma/contract'

type RenameInput = Pick<DictItem, 'id' | 'value' | 'label' | 'dictTypeId' | 'dictCode'> & {
  readonly actorId: string
}

export function useDictItemRename() {
  const queryClient = useQueryClient()
  const actorId = useAuthStore((state) => state.auth.user?.id)
  const mutationKey = ['dicts', 'renameItem', actorId] as const
  const pending = useMutationState({
    filters: { mutationKey, exact: true, status: 'pending' },
    select: (mutation: Mutation<DictItem, Error, RenameInput>) => mutation.state.variables,
  })
  const labels = new Map(
    pending.flatMap((input) => (input ? [[input.id, input.label] as const] : [])),
  )

  const mutation = useMutation({
    mutationKey,
    networkMode: 'always',
    mutationFn: ({ id, label }: RenameInput) => orpcClient.dicts.updateItem({ id, label }),
    onSuccess: (saved, input) => {
      if (useAuthStore.getState().auth.user?.id !== input.actorId) {
        return
      }
      // 排序或其他行的写入可能已先完成，只合并本次保存的标签。
      queryClient.setQueriesData<ListDictItemsOutput>(
        { queryKey: orpc.dicts.listItems.key({ input: { dictTypeId: saved.dictTypeId } }) },
        (page) =>
          page && {
            ...page,
            items: page.items.map((item) =>
              item.id === saved.id ? { ...item, label: saved.label } : item,
            ),
          },
      )
      toast.success(m.dicts_item_updated())
    },
    onError: (error, input) => {
      if (useAuthStore.getState().auth.user?.id === input.actorId) {
        applyServerError(error, undefined, (reason) =>
          m.dicts_rename_unconfirmed({ value: input.value, label: input.label, reason }),
        )
      }
    },
    onSettled: async (_, __, input) => {
      const { dictTypeId, dictCode } = input
      if (useAuthStore.getState().auth.user?.id !== input.actorId) {
        return
      }
      // 连接中断时服务端可能已经提交，重新读取后再移除该行的乐观值。
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: orpc.dicts.listItems.key({ input: { dictTypeId } }),
        }),
        queryClient.invalidateQueries({ queryKey: dictQueryOptions(dictCode).queryKey }),
      ])
    },
  })

  return {
    labels,
    rename(item: DictItem, label: string) {
      if (!actorId) {
        return
      }
      mutation.mutate({
        actorId,
        id: item.id,
        value: item.value,
        dictTypeId: item.dictTypeId,
        dictCode: item.dictCode,
        label: label.trim(),
      })
    },
  }
}
