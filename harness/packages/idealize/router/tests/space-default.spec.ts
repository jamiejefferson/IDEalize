import { describe, expect, it } from 'vitest'
import { rowFor } from '../src/decide.ts'
import type { Candidate } from '../src/decide.ts'
import { SHIPPED_SCORES } from '../src/score-table.ts'
import { LIGHT_SPEED, spaceDefault } from '../src/space-default.ts'
import type { OwnModelSpace } from '../src/space-default.ts'

const model = (provider: string, id: string, price: Candidate['price'], images: boolean | undefined = true): Candidate => ({ provider, model: id, label: id, price, images })
const opus = model('anthropic', 'claude-opus-5', { input: 15, output: 75 })
const haiku = model('anthropic', 'claude-haiku-5', { input: 1, output: 5 })
const mini = model('openai-codex', 'gpt-5.4-mini', 'free')
const flagship = model('openai-codex', 'gpt-6.3', 'free')
const blind = model('openrouter', 'deepseek/deepseek-v4.1-flash', { input: 0.1, output: 0.2 }, false)
const pool = model('openrouter', 'google/gemini-3-flash:free', 'free')
const mystery = model('openrouter', 'acme/brand-new-1', 'free')

const even = { cost: 1, speed: 1, intelligence: 1 }
const pick = (space: OwnModelSpace, candidates: Candidate[], excluded: string[] = []): string | undefined =>
  spaceDefault(space, { candidates, excluded, weights: even })?.model

describe('the model a Studio or 3D chat starts on', () => {
  it('gives Studio a light model that sees pictures, and 3D a strong one', () => {
    const all = [opus, flagship, haiku, mini, blind, pool, mystery]
    expect(pick('studio', all)).toBe('gpt-5.4-mini')
    expect(pick('3d', all)).toBe('gpt-6.3')
    // A cheaper light model that cannot see the picture comes after one that can.
    expect(pick('studio', [blind, haiku])).toBe('claude-haiku-5')
  })

  it('passes over unticked models and OpenRouter\'s shared free ones', () => {
    expect(pick('studio', [mini, haiku], ['openai-codex/gpt-5.4-mini'])).toBe('claude-haiku-5')
    expect(pick('studio', [pool])).toBeUndefined()
  })

  it('never lands on a model made for one job, however it scores', () => {
    const google = (id: string): Candidate => model('google', id, { input: 1, output: 5 })
    const narrow = ['gemini-2.5-computer-use-preview-10-2025', 'gemini-3.1-flash-lite-image', 'gemini-3.1-flash-live-preview', 'deep-research-preview-04-2026', 'openai/gpt-audio-mini'].map(google)
    expect(pick('studio', narrow)).toBeUndefined()
    expect(pick('studio', [...narrow, google('gemini-3.8-flash')])).toBe('gemini-3.8-flash')
    expect(pick('3d', [...narrow, google('gemini-3.1-pro-preview')])).toBe('gemini-3.1-pro-preview')
  })

  it('takes the newer of two models that score the same, and the finished one before its preview', () => {
    const google = (id: string): Candidate => model('google', id, { input: 1, output: 5 })
    for (const order of [['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.8-flash-preview'], ['gemini-3.8-flash-preview', 'gemini-3.8-flash', 'gemini-2.5-flash']]) {
      expect(pick('studio', order.map(google))).toBe('gemini-3.8-flash')
    }
  })

  it('stays on the organisation\'s gateway when one is connected', () => {
    expect(pick('studio', [mini, model('gateway-anthropic', 'claude-haiku-5', { input: 1, output: 5 })])).toBe('claude-haiku-5')
  })

  it('settles for what is connected, and says nothing when nothing is', () => {
    expect(pick('studio', [opus])).toBe('claude-opus-5')
    expect(pick('studio', [blind])).toBe('deepseek/deepseek-v4.1-flash')
    expect(pick('3d', [mystery])).toBe('acme/brand-new-1')
    expect(pick('studio', [])).toBeUndefined()
  })

  it('draws the light line between the small families and the flagships', () => {
    const speed = (id: string): number => rowFor({ provider: 'x', model: id }, SHIPPED_SCORES).row.speed
    for (const light of ['claude-haiku-5', 'gpt-5.4-mini', 'google/gemini-3-flash', 'deepseek-v4.1-flash']) expect(speed(light)).toBeGreaterThanOrEqual(LIGHT_SPEED)
    for (const heavy of ['claude-opus-5', 'claude-sonnet-5', 'gpt-6.3', 'google/gemini-3-pro']) expect(speed(heavy)).toBeLessThan(LIGHT_SPEED)
  })
})
