import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { setLiveCatalog } from '../src/catalog-addendum.ts'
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
    const other = { ...FABLE, id: 'example/thinker', name: 'Example: Thinker' }
    setLiveCatalog('openrouter', [other])
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    await assemble(ctx, { provider: 'gateway-openrouter', model: other.id, messages: [] })
    expect(server.requests[0]).toMatchObject({ reasoning: { effort: 'none' } })
  })
})
