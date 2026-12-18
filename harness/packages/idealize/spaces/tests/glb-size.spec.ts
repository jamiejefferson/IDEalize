/**
 * A finish put back at its sketch's size: Meshy 7 returned the test chair at
 * twice its sketch's size on 16 Dec 2026.
 */
import { describe, expect, it } from 'vitest'
import { glbBox, longest, matchSize } from '../src/glb-size.ts'
import { glb } from './glb-fixture.ts'

describe('the size of a GLB', () => {
  it('reads the box through its nodes\' moves and scales', () => {
    expect(glbBox(glb([-0.5, 0, -0.5], [0.5, 1, 0.5]))).toEqual({ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] })
    expect(glbBox(glb([-0.5, 0, -0.5], [0.5, 1, 0.5], { scale: [2, 2, 2], translation: [0, 1, 0] })))
      .toEqual({ min: [-1, 1, -1], max: [1, 3, 1] })
    // A quarter turn about the vertical swaps width and depth.
    const turned = glbBox(glb([-1, 0, -0.25], [1, 1, 0.25], { rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] }))
    expect(turned?.max.map(value => Math.round(value * 1000) / 1000)).toEqual([0.25, 1, 1])
  })

  it('puts a finish at twice the size back on its sketch\'s box, keeping its data', () => {
    const sketch = glb([-0.5, -0.37, -0.46], [0.5, 0.37, 0.46])
    const finish = glb([-1, -0.74, -0.92], [1, 0.74, 0.92])
    const { bytes, scale } = matchSize(finish, sketch)
    expect(scale).toBe(0.5)
    const box = glbBox(bytes)!
    expect(box.min.map(value => Math.round(value * 1e6) / 1e6)).toEqual([-0.5, -0.37, -0.46])
    expect(longest(box)).toBeCloseTo(1, 6)
    // The binary chunk travels unchanged, and the file states its own length.
    expect([...bytes.subarray(bytes.byteLength - 16)]).toEqual([8, 0, 0, 0, 0x42, 0x49, 0x4e, 0x00, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true)).toBe(bytes.byteLength)
  })

  it('moves a finish that drifted off its sketch, and leaves one already in place untouched', () => {
    const sketch = glb([0, 0, 0], [1, 1, 1])
    expect(glbBox(matchSize(glb([2, 0, 0], [3, 1, 1]), sketch).bytes)?.min.map(value => Math.round(value * 1e6) / 1e6)).toEqual([0, 0, 0])
    const same = glb([0, 0, 0], [1, 1, 1])
    expect(matchSize(same, sketch)).toEqual({ bytes: same, scale: 1 })
  })

  it('refuses a file that is not a GLB', () => {
    expect(() => glbBox(new TextEncoder().encode('not a model at all'))).toThrow('That is not a GLB file.')
  })
})
