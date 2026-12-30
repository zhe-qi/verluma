import type { z } from 'zod'
export function parseEventData<T>(data: string, schema: z.ZodType<T>): T | undefined {
  let json: unknown
  try {
    json = JSON.parse(data)
  } catch {
    return undefined
  }
  return schema.safeParse(json).data
}
