import { ERROR_CATALOG, INFRA_ERROR_CATALOG, type ErrorCode } from '@verluma/contract/errors'

const catalog = { ...ERROR_CATALOG, ...INFRA_ERROR_CATALOG }
type HttpErrorCode = keyof typeof catalog
type TemplatedCode = {
  [K in ErrorCode]: (typeof ERROR_CATALOG)[K]['params'] extends readonly [] ? never : K
}[ErrorCode]

/** 带占位符的目录文案须由调用方先渲染。 */
export type HttpErrorInput = { readonly status?: number } & (
  | { readonly code: HttpErrorCode; readonly message: string }
  | { readonly code: Exclude<HttpErrorCode, TemplatedCode>; readonly message?: string }
)

export function buildHttpErrorResponse(error: HttpErrorInput, traceId: string) {
  const entry = catalog[error.code]
  return {
    status: error.status ?? entry.status,
    body: { code: error.code, message: error.message ?? entry.message, traceId },
  }
}
