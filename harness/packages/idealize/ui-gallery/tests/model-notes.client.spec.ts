/** The message notes on a 3D model leave in, and how the chat shows it back. */
import { expect, it } from 'vitest'
import { modelNotesMessage, partLabel, withoutModelTag } from '../src/client/model-notes.ts'
import type { ModelNote } from '../src/client/model-notes.ts'

const note = (over: Partial<ModelNote> = {}): ModelNote => ({
  id: 1, part: 'Bonnet_scoop · a1b2', at: { point: [0.12345, 1, 2], normal: [0, 1, 0] }, seconds: 0, camera: [3, 2, 1.00049], text: 'Widen it', ...over,
})

it('reads a part\'s name without its id', () => {
  expect(partLabel('Bonnet_scoop · a1b2')).toBe('Bonnet scoop')
})

it('numbers the notes, adds what was typed, and ends with the tag the model reads', () => {
  const sent = modelNotesMessage({ version: 'v7', file: 'Scene.glb', sha256: 'abc' }, [note(), note({ id: 2, seconds: 1.25, text: 'Hold here' })], ' Keep the colour ')
  expect(sent.split('\n').slice(0, 4)).toEqual(['1. Bonnet scoop: Widen it', '2. Bonnet scoop (at 1.3 s): Hold here', '', 'Keep the colour'])
  const tag = JSON.parse(sent.slice(sent.indexOf('[3D notes ') + 10, -1)) as { task: string; version: string; notes: unknown[] }
  expect(tag.task).toContain('Apply these notes')
  expect(tag.version).toBe('v7')
  expect(tag.notes[0]).toEqual({ part: 'Bonnet_scoop · a1b2', at: [0.123, 1, 2], seconds: 0, camera: [3, 2, 1] })
  expect(withoutModelTag(sent)).toBe('1. Bonnet scoop: Widen it\n2. Bonnet scoop (at 1.3 s): Hold here\n\nKeep the colour')
})

it('asks only for a review when the file is not in the scene', () => {
  expect(modelNotesMessage({ file: 'Chair.glb', sha256: 'abc' }, [note()], '')).toContain('Review only.')
})

it('leaves an ordinary message as it is', () => {
  expect(withoutModelTag('Make it longer')).toBe('Make it longer')
  expect(withoutModelTag('What is a [3D notes tag?')).toBe('What is a [3D notes tag?')
})
