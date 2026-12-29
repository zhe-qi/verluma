import { requireEnterpriseAdmin } from '@/features/system/enterprise-identity/access'
import { orpc } from '@/lib/orpc'
import { noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/enterprise-identity')({
  staticData: { activeOnly: true },
  beforeLoad: requireEnterpriseAdmin,
  loader: ({ context }) =>
    context.prefetch((client) =>
      client.query(orpc.enterpriseIdentity.status.queryOptions({ input: {} })).then(noop, noop),
    ),
})
