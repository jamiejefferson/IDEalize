/**
 * Tags: the `@name` that means a person. A first name is a tag only while one
 * person has it; the whole name always works.
 */
import { describe, expect, it } from 'vitest'
import { findTagged, tagOf } from '../src/tags.ts'

const TJ = { id: '1', name: 'TJ Smith' }
const TESS = { id: '2', name: 'Tess  Jones' }
const TEO = { id: '3', name: 'Tess Okoro' }
const ZED = { id: '4', name: 'Zed' }
const TESSOKORO = { id: '5', name: 'tess' }

describe('findTagged', () => {
  it('reads a whole name, a name run together and a first name, with or without the @', () => {
    const people = [TJ, TESS, ZED]
    expect(findTagged('@TJ', people)).toEqual([TJ])
    expect(findTagged(' tj smith ', people)).toEqual([TJ])
    expect(findTagged('@tjsmith', people)).toEqual([TJ])
    expect(findTagged('@TessJones', people)).toEqual([TESS])
    expect(findTagged('zed', people)).toEqual([ZED])
  })

  it('returns everyone a shared first name could mean, and nobody for an unknown or empty tag', () => {
    expect(findTagged('@Tess', [TJ, TESS, TEO])).toEqual([TESS, TEO])
    expect(findTagged('@Tess', [TESS, TEO, TESSOKORO])).toEqual([TESSOKORO])
    expect(findTagged('@Zoe', [TJ, TESS])).toEqual([])
    expect(findTagged('@', [TJ])).toEqual([])
  })
})

describe('tagOf', () => {
  it('gives a first name to the one person who has it and the whole name to those who share one', () => {
    const people = [TJ, TESS, TEO, ZED]
    expect(people.map(person => tagOf(person, people))).toEqual(['TJ', 'TessJones', 'TessOkoro', 'Zed'])
    expect(tagOf({ id: '9', name: '  ' }, [])).toBe('')
  })
})
