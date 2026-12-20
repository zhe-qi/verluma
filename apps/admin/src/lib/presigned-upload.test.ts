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
