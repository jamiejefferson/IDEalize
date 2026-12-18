// @vitest-environment jsdom
/**
 * The sun in a light setting's picture: found where the picture is brightest, dimmed out of the
 * sky, and given back as a light of the same strength, so the place gets the same light in total.
 */
import { expect, it } from 'vitest'
import { takeSun } from '../src/client/model-stage.ts'

/** A sky of even brightness, with a sun of 3 by 3 pixels at the given place in the picture. */
function sky(width: number, height: number, sun?: { column: number; row: number; bright: number }) {
  const data = new Float32Array(width * height * 4).fill(0.2)
  if (sun !== undefined) {
    for (let row = sun.row - 1; row <= sun.row + 1; row += 1) {
      for (let column = sun.column - 1; column <= sun.column + 1; column += 1) {
        data.fill(sun.bright, (row * width + column) * 4, (row * width + column) * 4 + 3)
      }
    }
  }
  return { width, height, data }
}
/** All the light the picture sends, each pixel weighed by its share of the sky. */
function total(picture: { width: number; height: number; data: Float32Array }): number {
  let sum = 0
  for (let at = 0; at < picture.width * picture.height; at += 1) {
    const up = (0.5 - (Math.floor(at / picture.width) + 0.5) / picture.height) * Math.PI
    sum += (picture.data[at * 4 + 1] ?? 0) * Math.cos(up) * (2 * Math.PI / picture.width) * (Math.PI / picture.height)
  }
  return sum
}

it('finds a low sun where the picture has it, and moves its light out of the sky without losing any', () => {
  // Three quarters of the way across and just above the middle row: low, round towards +z.
  const picture = sky(256, 128, { column: 192, row: 58, bright: 5000 })
  const before = total(picture)
  const sun = takeSun(picture)
  expect(sun).toBeDefined()
  expect(sun?.direction.y).toBeGreaterThan(0)
  expect(sun?.direction.y).toBeLessThan(0.2)
  expect(sun?.direction.z).toBeGreaterThan(0.95)
  expect(picture.data.reduce((most, value) => Math.max(most, value), 0)).toBeLessThan(10)
  expect((sun?.strength ?? 0) + total(picture)).toBeCloseTo(before, 3)
})

it('finds no sun in an even sky, as at dusk, and leaves the picture alone', () => {
  const picture = sky(256, 128)
  expect(takeSun(picture)).toBeUndefined()
  expect(picture.data.every(value => value === Math.fround(0.2))).toBe(true)
})
