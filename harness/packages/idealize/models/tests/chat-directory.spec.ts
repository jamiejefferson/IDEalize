import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatDirectories, readDirectory } from '../src/chat-directory.ts'
import { nativeDirectory } from '@idealize/services'

const limits = { defaultContextWindow: 8192, defaultMaxTokens: 4096 }
const session = { accountId: 'test-account', access: 'test-secret' }
const model = {
  slug: 'gpt-future', display_name: 'Future', visibility: 'list', supported_in_api: true, input_modalities: ['text', 'image'],
  supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }], context_window: 272000, base_instructions: 'private',
}
const signal = new AbortController().signal
const request = (provider: string) => readDirectory(provider, limits, session, signal)
afterEach(() => { vi.unstubAllGlobals() })

describe('connected model directories', () => {
  it('reads the signed-in Codex catalogue, excluding internal models and untrusted fields', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [
      model, model, { ...model, slug: 'not-listed', visibility: 'hide' }, { ...model, slug: 'web-only', supported_in_api: false },
      null, { ...model, slug: '../invalid' }, { ...model, slug: 'line break' },
    ] }))
    vi.stubGlobal('fetch', fetcher)
    expect(await request('openai-codex')).toEqual([{
      id: model.slug, name: 'Future', vision: true, reasoning: true, efforts: ['medium', 'high'],
      contextWindow: 272000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }])
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(url).toMatch(/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=\d+\.\d+\.\d+$/u)
    expect(init?.redirect).toBe('error')
    expect(init?.headers).toMatchObject({ authorization: 'Bearer test-secret', 'ChatGPT-Account-Id': session.accountId })
  })

  it('uses each protocol’s pagination and credential headers', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-a' }], has_more: true, last_id: 'a&b' }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-b', max_input_tokens: 500, max_tokens: 100 }] }))
      .mockResolvedValueOnce(Response.json({ models: [{ name: 'models/image-only' }], nextPageToken: 'next' }))
      .mockResolvedValueOnce(Response.json({ models: [{ name: 'models/gemini-new', supportedGenerationMethods: ['generateContent'],
        inputTokenLimit: 1000, outputTokenLimit: 300 }] }))
    vi.stubGlobal('fetch', fetcher)
    expect(await request('anthropic')).toMatchObject([{ id: 'claude-a' }, { id: 'claude-b', contextWindow: 500, maxTokens: 100 }])
    expect(fetcher.mock.calls[1]?.[0]).toBe('https://api.anthropic.com/v1/models?limit=100&after_id=a%26b')
    expect(fetcher.mock.calls[1]?.[1]?.headers).toEqual({ accept: 'application/json', 'x-api-key': session.access, 'anthropic-version': '2023-06-01' })
    expect(await request('google')).toMatchObject([{ id: 'gemini-new', contextWindow: 1000, maxTokens: 300 }])
    expect(fetcher.mock.calls[3]?.[0]).toMatch(/pageToken=next/u)
    expect(fetcher.mock.calls[3]?.[1]?.headers).toEqual({ accept: 'application/json', 'x-goog-api-key': session.access })
  })

  it('ignores unsupported transports and explicit lists, and filters non-chat API models', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      { id: 'gpt-future' }, { id: 'gpt-realtime' }, { id: 'gpt-image-3' }, { id: 'gpt-a:batch' }, { id: 'text-embedding-new' },
      { id: 'gpt-a', supports_tools: false }, { id: 'gpt-b', output_modalities: ['audio'] },
    ] }))
    vi.stubGlobal('fetch', fetcher)
    for (const profile of [{ models: [{}] }, { baseURL: 'https://elsewhere.invalid' }, { catalog: 'anthropic' }]) {
      expect(await readDirectory('openai', profile, session, signal)).toEqual([])
    }
    expect(await request('gateway-anthropic')).toEqual([])
    expect(await request('openai')).toMatchObject([{ id: 'gpt-future', contextWindow: 8192 }])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({ accept: 'application/json', authorization: 'Bearer test-secret' })
    expect(nativeDirectory('deepseek')?.url).toBe('https://api.deepseek.com/models')
    expect(nativeDirectory('openrouter')).toBeUndefined()
  })

  it('rejects repeating pagination and oversized pages', async () => {
    const page = { data: [{ id: 'partial' }], has_more: true, last_id: 'loop' }
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(new Response('x'.repeat(8 * 1024 * 1024 + 1))))
    expect(await request('anthropic')).toEqual([])
    await expect(request('google')).rejects.toThrow('too large')
  })

  it('picks up a release during a session and survives an empty response without losing the list', async () => {
    const home = mkdtempSync(join(tmpdir(), 'market-live-'))
    const cache = new ChatDirectories(home)
    const provider = 'openai-codex'
    const read = () => cache.refresh(provider, limits, session, 900000)
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [model] }))
      .mockResolvedValueOnce(Response.json({ models: [model, { ...model, slug: 'after-boot' }] }))
      .mockResolvedValueOnce(Response.json({ models: [] }))
    vi.stubGlobal('fetch', fetcher)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await read()
      expect(cache.visible(provider, 'after-boot')).toBe(false)
      vi.advanceTimersByTime(900000)
      await read()
      expect(cache.visible(provider, 'after-boot')).toBe(true)
      vi.advanceTimersByTime(900000)
      await read()
      expect(cache.visible(provider, 'after-boot')).toBe(true)
      expect(cache.visible(provider, 'hidden')).toBe(false)
      expect(fetcher).toHaveBeenCalledTimes(3)
      cache.retain(new Set())
      expect(cache.visible(provider, 'hidden')).toBe(true)
    } finally {
      vi.useRealTimers()
      await cache.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('coalesces reads, restores only metadata after restart and isolates accounts during outages', async () => {
    const home = mkdtempSync(join(tmpdir(), 'market-test-'))
    let cache = new ChatDirectories(home)
    const provider = 'openai-codex'
    const read = () => cache.refresh(provider, limits, session, 60_000)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ models: [model] })).mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', fetcher)
    try {
      await Promise.all([read(), read()])
      await read()
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(cache.visible(provider, 'unlisted')).toBe(false)
      const dir = join(home, 'service-catalogues')
      expect(readFileSync(join(dir, readdirSync(dir)[0] ?? ''), 'utf8')).not.toMatch(/test-secret|test-account|private/u)
      await cache.close()
      cache = new ChatDirectories(home)
      await read()
      expect(cache.visible(provider, 'unlisted')).toBe(false)
      expect(cache.visible(provider, model.slug)).toBe(true)
      await cache.refresh(provider, limits, { ...session, accountId: 'other' }, 60_000)
      expect(cache.visible(provider, 'unlisted')).toBe(true)
      expect(fetcher).toHaveBeenCalledTimes(3)
    } finally {
      await cache.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
