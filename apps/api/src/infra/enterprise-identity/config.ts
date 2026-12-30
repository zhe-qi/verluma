import { readFile } from 'node:fs/promises'

import { Effect } from 'effect'
import { z } from 'zod'

import { EnterpriseApplicationSchema } from '@verluma/contract'

const jobSchema = z.strictObject({
  tenantId: z.uuid().toLowerCase(),
  connectorId: z.uuid().toLowerCase(),
  intervalSeconds: z.int().positive(),
  dingtalkStream: z.boolean().default(false),
  feishuStream: z.boolean().default(false),
})
const configSchema = z
  .strictObject({
    tenantId: z.uuid().toLowerCase().optional(),
    login: z
      .array(
        z.strictObject({
          connectorId: z.uuid().toLowerCase(),
          web: z.boolean().default(false),
          client: z.boolean().default(false),
        }),
      )
      .default([]),
    callbacks: z
      .array(
        z.strictObject({
          connectorId: z.uuid().toLowerCase(),
          mode: z.enum(['dingtalk', 'feishu', 'wecom_sync']),
          agentId: z.string().trim().min(1).optional(),
        }),
      )
      .default([]),
    applications: z
      .array(
        EnterpriseApplicationSchema.extend({
          appSecret: z.string().trim().min(1),
          token: z.string().trim().min(1).optional(),
          dingtalkHrm: z.boolean().or(z.literal('v1')).optional(),
          aesKey: z.string().trim().min(1).optional(),
        }),
      )
      .default([]),
    keyring: z
      .strictObject({
        active: z.string().min(1),
        keys: z.record(
          z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
          z
            .base64()
            .length(44)
            .refine((value) => Buffer.from(value, 'base64').length === 32),
        ),
      })
      .refine((value) => Object.hasOwn(value.keys, value.active)),
    jobs: z
      .array(jobSchema)
      .refine((jobs) => new Set(jobs.map((job) => job.connectorId)).size === jobs.length)
      .default([]),
  })
  .refine(({ tenantId, applications, jobs, callbacks, login }) => {
    const apps = applications.map(({ platform, enterpriseId, appId }) =>
      JSON.stringify([platform, enterpriseId, appId]),
    )
    return (
      (tenantId !== undefined || (!applications.length && !login.length && !callbacks.length)) &&
      new Set(callbacks.map((item) => item.connectorId)).size === callbacks.length &&
      new Set(login.map((item) => item.connectorId)).size === login.length &&
      !jobs.some((job) => job.dingtalkStream && job.feishuStream) &&
      applications.every((app) => !app.dingtalkHrm || app.platform === 'dingtalk') &&
      new Set(apps).size === apps.length &&
      (!tenantId || jobs.every((job) => job.tenantId === tenantId))
    )
  })

export type EnterpriseJob = z.infer<typeof jobSchema>
// 原始解析错误可能包含密钥和应用凭证，禁止传给日志或调用者。
export const loadEnterpriseConfig = (file: string) =>
  Effect.tryPromise({
    try: async () => configSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
    catch: () => new Error('企业同步配置文件不可读取或格式无效'),
  })
