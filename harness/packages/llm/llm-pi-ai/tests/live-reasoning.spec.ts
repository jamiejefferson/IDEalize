import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { setLiveCatalog } from '../src/catalog-addendum.ts'
import { catalogModels } from '../src/catalog.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

// Fable 5.2 reached OpenRouter only through the live directory, and a turn with no effort chosen went out with
// `reasoning: { effort: "none" }`. OpenRouter answered 400 "Reasoning is mandatory for this endpoint" (9 Dec 2026).
const FABLE = {
  id: 'anthropic/claude-fable-5.2', name: 'Anthropic: Claude Fable 5.2', vision: true, reasoning: true,
  contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
}

async function harness(url: string): Promise<Context> {
  vi.stubEnv('GATEWAY_API_KEY', 'test-key')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: { 'gateway-openrouter': { catalog: 'openrouter', baseURL: `${url}/v1`, apiKeyEnv: 'GATEWAY_API_KEY' } },
  })
  return ctx
}

describe('a live-directory Claude model', () => {
  afterEach(async () => { setLiveCatalog('openrouter', []); vi.unstubAllEnvs(); await closeMockServers() })

  it('never asks for reasoning off when no effort is chosen', async () => {
    setLiveCatalog('openrouter', [FABLE])
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    await assemble(ctx, { provider: 'gateway-openrouter', model: FABLE.id, messages: [] })
    expect(server.requests[0]).not.toHaveProperty('reasoning')
  })

  it('still sends a chosen effort', async () => {
    setLiveCatalog('openrouter', [FABLE])
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    await assemble(ctx, { provider: 'gateway-openrouter', model: FABLE.id, reasoningEffort: ReasoningEffortId('high'), messages: [] })
    expect(server.requests[0]).toMatchObject({ reasoning: { effort: 'high' } })
  })

  it('leaves another maker\'s model able to switch reasoning off', async () => {
    const other = { ...FABLE, id: 'example/thinker', name: 'Example: Thinker', reasoningOff: true }
    setLiveCatalog('openrouter', [other])
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    await assemble(ctx, { provider: 'gateway-openrouter', model: other.id, messages: [] })
    expect(server.requests[0]).toMatchObject({ reasoning: { effort: 'none' } })
  })

  // GPT-6.3 Astra failed the way Fable 5.2 had (12 Dec 2026): 151 models from many makers must reason, so the rule
  // follows what the directory says and no longer the maker's name.
  it('sends nothing to another maker\'s model that must reason, or whose rule is unknown', async () => {
    for (const rule of [{ reasoningOff: false }, {}]) {
      const astra = { ...FABLE, ...rule, id: 'openai/gpt-6.3-astra', name: 'OpenAI: GPT-6.3 Astra' }
      setLiveCatalog('openrouter', [astra])
      const server = await mockServer([{ events: textEvents }, { events: textEvents }])
      const ctx = await harness(server.url)
      await assemble(ctx, { provider: 'gateway-openrouter', model: astra.id, messages: [] })
      expect(server.requests[0]).not.toHaveProperty('reasoning')
      await assemble(ctx, { provider: 'gateway-openrouter', model: astra.id, reasoningEffort: ReasoningEffortId('medium'), messages: [] })
      expect(server.requests[1]).toMatchObject({ reasoning: { effort: 'medium' } })
      setLiveCatalog('openrouter', [])
    }
  })

  it('corrects a shipped model the directory says must reason, and leaves the rest of it alone', () => {
    const shipped = [...catalogModels('openrouter').values()].find(model => model.reasoning && model.thinkingLevelMap?.off !== null)!
    setLiveCatalog('openrouter', [{ ...FABLE, id: shipped.id, name: 'Renamed', reasoningOff: true }])
    expect(catalogModels('openrouter').get(shipped.id)).toEqual(shipped)
    setLiveCatalog('openrouter', [{ ...FABLE, id: shipped.id, name: 'Renamed', reasoningOff: false }])
    expect(catalogModels('openrouter').get(shipped.id)).toEqual({ ...shipped, thinkingLevelMap: { ...shipped.thinkingLevelMap, off: null } })
  })
})
