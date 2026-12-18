/**
 * The Director's proposals on the phone: one message with Send it and Skip,
 * presses answered through comm, and the message rewritten once settled.
 */

import { describe, expect, it } from 'vitest'
import { DirectorRelay, type DirectorProposalEvent } from '../src/director.ts'
import type { Keyboard, Messenger } from '../src/ports.ts'

const PROPOSAL: DirectorProposalEvent = {
  id: '1a2b3c4d', name: 'R2-D2', project: '/Users/jj/dev/idealize', message: 'Yes, commit it and start stage 4.', status: 'open',
}

function bench(options: { paired?: boolean; answer?: { ok: boolean; error?: string } } = {}) {
  const sent: { text: string; keyboard?: Keyboard }[] = []
  const edits: { id: number; text: string }[] = []
  const toasts: (string | undefined)[] = []
  const answered: [string, string][] = []
  const messenger: Messenger = {
    send: async (text, keyboard) => { sent.push({ text, ...keyboard === undefined ? {} : { keyboard } }); return 42 },
    edit: async (id, text) => { edits.push({ id, text }) },
    typing: async () => {},
    answer: async (_query, text) => { toasts.push(text) },
  }
  const relay = new DirectorRelay({
    messenger,
    enabled: () => options.paired !== false,
    answer: async (action, id) => { answered.push([action, id]); return options.answer ?? { ok: true } },
  })
  return { relay, sent, edits, toasts, answered }
}

describe('Director proposals on Telegram', () => {
  it('sends an open proposal once, with Send it and Skip buttons', async () => {
    const { relay, sent } = bench()
    await relay.onProposal(PROPOSAL)
    await relay.onProposal(PROPOSAL)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.text).toContain('R2-D2 (idealize) stopped. I\'d send:')
    expect(sent[0]?.text).toContain('"Yes, commit it and start stage 4."')
    expect(sent[0]?.keyboard).toEqual([[{ text: 'Send it', data: 'd:1a2b3c4d:s' }, { text: 'Skip', data: 'd:1a2b3c4d:k' }]])
  })

  it('sends nothing while the phone is not paired', async () => {
    const { relay, sent } = bench({ paired: false })
    await relay.onProposal(PROPOSAL)
    expect(sent).toHaveLength(0)
  })

  it('answers a press through the Director, and rewrites the message once it settles', async () => {
    const { relay, answered, edits } = bench()
    await relay.onProposal(PROPOSAL)
    expect(await relay.press('q1', 'd:1a2b3c4d:s')).toBe(true)
    expect(answered).toEqual([['send', '1a2b3c4d']])
    await relay.onProposal({ ...PROPOSAL, status: 'sent' })
    expect(edits).toEqual([{ id: 42, text: 'R2-D2 (idealize) stopped. I\'d send:\n\n"Yes, commit it and start stage 4."\n\nSent.' }])
  })

  it('clears the buttons and shows why when a press is refused', async () => {
    const { relay, edits, toasts } = bench({ answer: { ok: false, error: 'R2-D2 has moved on since, so nothing was sent.' } })
    await relay.onProposal(PROPOSAL)
    await relay.press('q1', 'd:1a2b3c4d:k')
    expect(toasts).toEqual(['R2-D2 has moved on since, so nothing was sent.'])
    expect(edits[0]?.text).toContain('moved on')
  })

  it('leaves presses that are not its own to the other handlers', async () => {
    const { relay, answered } = bench()
    expect(await relay.press('q1', 'a:abc:y')).toBe(false)
    expect(await relay.press('q1', 'd:nothex!:s')).toBe(false)
    expect(answered).toHaveLength(0)
  })
})
