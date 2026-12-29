import { expect, it, vi } from 'vitest'

import { uploadPresignedFile } from './presigned-upload'

it('直传空间不足时提示联系管理员，保留其他错误原来的状态提示', async () => {
  using request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 507 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  const upload = () =>
    uploadPresignedFile(
      new File(['ok'], 'sample.txt'),
      {
        uploadUrl: 'https://storage.invalid/sample',
        method: 'PUT',
        headers: {},
      },
      (status) => '上传失败 ' + status,
    )
  await expect(upload()).rejects.toThrow(/文件存储空间不足|File storage is full/)
  await expect(upload()).rejects.toThrow('上传失败 403')
  expect(request).toHaveBeenCalledTimes(2)
})

it('调用者取消后中断直传，下一次选择同名文件使用独立信号', async () => {
  const controller = new AbortController()
  using request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
    if (!options?.signal) {
      throw new Error('缺少中断信号')
    }
    options.signal.throwIfAborted()
    return new Response()
  })
  const upload = (signal: AbortSignal) =>
    uploadPresignedFile(
      new File(['ok'], 'sample.txt'),
      { uploadUrl: 'https://storage.invalid/sample', method: 'PUT', headers: {} },
      () => '上传失败',
      signal,
    )
  controller.abort()
  await expect(upload(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(upload(new AbortController().signal)).resolves.toBeUndefined()
  expect(request).toHaveBeenCalledTimes(2)
})

it('直传超时后即使收到成功响应也不再进入确认阶段', async () => {
  const timeout = new AbortController()
  using timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  using request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    timeout.abort(new DOMException('超时', 'TimeoutError'))
    return new Response()
  })
  await expect(
    uploadPresignedFile(
      new File(['ok'], 'sample.txt'),
      { uploadUrl: 'https://storage.invalid/sample', method: 'PUT', headers: {} },
      () => '上传失败',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ name: 'TimeoutError' })
  expect(timer).toHaveBeenCalledWith(300_000)
  expect(request).toHaveBeenCalledOnce()
})
