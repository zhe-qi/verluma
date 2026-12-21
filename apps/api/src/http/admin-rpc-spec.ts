import { getOpenAPIMeta, openapi, OpenAPIGenerator, type OpenAPIV3_2 } from '@orpc/openapi'
import {
  os,
  Procedure,
  walkProcedureContractsAsync,
  type AnyProcedure,
  type AnyRouter,
} from '@orpc/server'
import { ZodToJsonSchemaConverter } from '@orpc/zod'

import { ORPC_ERROR_STATUS_MAP } from '#shared/orpc'
import { getAccessMeta } from '@verluma/contract'

function rpcEnvelope(schema: OpenAPIV3_2.SchemaObject): OpenAPIV3_2.SchemaObject {
  return { type: 'object', properties: { json: schema }, required: ['json'] }
}

function wrapJsonContent(
  body: OpenAPIV3_2.MediaTypeObject | OpenAPIV3_2.ReferenceObject | undefined,
): void {
  if (body && 'schema' in body && body.schema !== undefined) {
    body.schema = rpcEnvelope(body.schema)
  }
}

/** 从已挂载的管理端过程生成 Scalar 文档，使用 RPC 路径与 JSON 信封。 */
export async function generateAdminRpcSpec(router: AnyRouter) {
  const procedures: Record<string, AnyProcedure> = {}
  await walkProcedureContractsAsync(router, (procedure, path) => {
    const { inputSchemas, outputSchemas, errorMap } = procedure['~orpc']
    const meta = getOpenAPIMeta(procedure)
    const successStatus = meta?.successStatus === 202 ? 202 : 200
    const access = getAccessMeta(procedure)
    const permission = access?.auth === 'authenticated' ? `权限：\`${access.permission}\`` : ''
    const stepUp =
      access?.auth === 'authenticated' && access.stepUp
        ? `操作复验（${access.stepUp}）：收到 STEP_UP_REQUIRED 后使用 auth.verifyStepUp 验证，携带 X-Verluma-Step-Up 请求头重试一次。`
        : ''
    const operationId = ['admin', ...path].join('.')
    const builder = os.meta(
      openapi({
        method: 'POST',
        path: `/admin/${path.map(encodeURIComponent).join('/')}`,
        operationId,
        tags: meta?.tags,
        summary: meta?.summary,
        successStatus,
        deprecated: meta?.deprecated,
        description: [meta?.description, permission, stepUp].filter(Boolean).join('\n\n'),
        spec(operation) {
          const requestBody = operation.requestBody
          if (requestBody && 'content' in requestBody) {
            wrapJsonContent(requestBody.content['application/json'])
          }

          const success = operation.responses?.[successStatus]
          if (success && 'content' in success) {
            wrapJsonContent(success.content?.['application/json'])
          }
          return operation
        },
      }),
    )
    procedures[operationId] = new Procedure({
      ...builder['~orpc'],
      inputSchemas,
      outputSchemas,
      errorMap,
      handler: () => undefined,
    })
  })

  return new OpenAPIGenerator({ converters: [new ZodToJsonSchemaConverter()] }).generate(
    procedures,
    {
      version: '3.1.0',
      errorStatuses: ORPC_ERROR_STATUS_MAP,
      errorResponseBodySchema: (_errors, _status, defaultSchema) => rpcEnvelope(defaultSchema()),
      base: {
        info: {
          title: 'Verluma 管理端 RPC',
          version: '1.0.0',
          description:
            '管理端接口使用 Better Auth 会话 Cookie。JSON 请求和响应通过 `json` 字段承载业务数据。',
        },
        servers: [{ url: '/api/rpc' }],
      },
    },
  )
}
