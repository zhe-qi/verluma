import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { tupleKey } from './tuple-key.ts'

it('复合键保留分隔符、空串、转义与各分量边界', async () => {
  const part = fc.oneof(fc.string(), fc.constantFrom('', ':', '/', '引号"', '\n', '\u0000', '\\'))
  await fc.assert(
    fc.property(part, part, part, (a, b, c) => {
      expect(JSON.parse(tupleKey(a, b, c))).toEqual([a, b, c])
      expect(tupleKey(a + ':' + b, c)).not.toEqual(tupleKey(a, b + ':' + c))
    }),
  )
})
