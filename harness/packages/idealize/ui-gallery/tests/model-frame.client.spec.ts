/** What the 3D view frames: the model without the set it stands on, whole in the free part of the stage. */
import { describe, expect, it } from 'vitest'
import { around, fitDistance, setPieces } from '../src/client/model-frame.ts'
import type { PartBox } from '../src/client/model-frame.ts'

const box = (name: string, min: PartBox['min'], max: PartBox['max']): PartBox => ({ name, min, max })
const body = box('Coachwork', [-2, 0.3, -1], [2, 1.4, 1])
const wheel = box('Wheel', [-1.5, 0, -1], [-0.9, 0.6, -0.8])

describe('setPieces', () => {
  it('leaves out a floor and a backdrop many times the model\'s size', () => {
    const floor = box('Plane', [-40, 0, -40], [40, 0, 40])
    const sweep = box('Studio_sweep', [-6, 0, -6], [6, 5, -4])
    expect([...setPieces([body, floor, wheel, sweep])].sort()).toEqual([1, 3])
  })

  it('leaves out a room that stands round the model', () => {
    expect([...setPieces([box('Cube', [-20, -1, -20], [20, 15, 20]), body, wheel])]).toEqual([0])
  })

  it('keeps every part of a model that has no set', () => {
    expect(setPieces([body, wheel]).size).toBe(0)
    expect(setPieces([body]).size).toBe(0)
  })

  it('keeps a part named like a set when it is the model\'s own size', () => {
    expect(setPieces([body, box('Floor_pan', [-1.8, 0.2, -0.9], [1.8, 0.25, 0.9])]).size).toBe(0)
  })
})

it('puts one box round several parts', () => {
  expect(around([body, wheel])).toEqual({ min: [-2, 0, -1], max: [2, 1.4, 1] })
})

describe('fitDistance', () => {
  const corners = [[-2, -1, 0], [2, 1, 0]] as const
  const fov = Math.PI / 6
  const size = { width: 1200, height: 900 }
  const clear = { left: 0, right: 0, top: 0, bottom: 0 }

  it('stands further back when the chat column covers part of the stage', () => {
    expect(fitDistance(corners, fov, size, { ...clear, left: 356 })).toBeGreaterThan(fitDistance(corners, fov, size, clear))
  })

  it('fits the widest corner inside the free width', () => {
    const inset = { ...clear, left: 356 }
    const distance = fitDistance(corners, fov, size, inset)
    const halfWidth = 2 / (distance * Math.tan(fov / 2)) * size.height / 2
    expect(halfWidth * 2).toBeLessThanOrEqual(size.width - inset.left)
  })
})
