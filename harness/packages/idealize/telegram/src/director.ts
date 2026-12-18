/**
 * The Director's proposals on the phone: each open proposal arrives as one
 * message with Send it and Skip buttons, and the message is rewritten once
 * the proposal is answered, here or in the app. Other words to send go
 * through Powell, who runs `idealize director change`.
 * @module @idealize/telegram/director
 */

import type { Keyboard, Messenger } from './ports.ts'

/** A Director proposal as comm emits it (`idealize/director-proposal`). */
export interface DirectorProposalEvent {
  id: string
  name: string
  project: string
  message: string
  status: 'open' | 'sent' | 'changed' | 'skipped' | 'stale'
}

/** Runs one `idealize director` action as the person. */
export type DirectorAnswer = (action: 'send' | 'skip', id: string) => Promise<{ ok: boolean; error?: string }>

const SETTLED: Record<Exclude<DirectorProposalEvent['status'], 'open'>, string> = {
  sent: 'Sent.',
  changed: 'Sent your words instead.',
  skipped: 'Skipped. It is left for you.',
  stale: 'The agent moved on, so nothing was sent.',
}

const folder = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

/** Text of a proposal's message. */
export function proposalText(proposal: DirectorProposalEvent): string {
  const where = proposal.project === '' ? '' : ` (${folder(proposal.project)})`
  return `${proposal.name}${where} stopped. I'd send:\n\n"${proposal.message}"\n\nOr tell Powell what to send instead.`
}

/** Proposal messages on the phone and the presses that answer them. */
export class DirectorRelay {
  /** Proposal id to the message that shows it; empties on restart, when the app still holds the proposal. */
  private readonly shown = new Map<string, { messageId: number; proposal: DirectorProposalEvent }>()

  constructor(private readonly options: { messenger: Messenger; enabled: () => boolean; answer: DirectorAnswer }) {}

  /**
   * A proposal opened or settled.
   * @param proposal - its current state.
   */
  async onProposal(proposal: DirectorProposalEvent): Promise<void> {
    const { messenger } = this.options
    const shown = this.shown.get(proposal.id)
    if (proposal.status === 'open') {
      if (shown !== undefined || !this.options.enabled()) return
      const keyboard: Keyboard = [[
        { text: 'Send it', data: `d:${proposal.id}:s` },
        { text: 'Skip', data: `d:${proposal.id}:k` },
      ]]
      const messageId = await messenger.send(proposalText(proposal), keyboard)
      if (messageId !== undefined) this.shown.set(proposal.id, { messageId, proposal })
      return
    }
    if (shown === undefined) return
    this.shown.delete(proposal.id)
    await messenger.edit(shown.messageId, `${proposalText(shown.proposal).split('\n\nOr tell')[0] ?? ''}\n\n${SETTLED[proposal.status]}`)
  }

  /**
   * A button press: one of this relay's when it starts `d:`.
   * @param queryId - the callback query to acknowledge.
   * @param data - the button's data.
   * @returns true when the press was the Director's.
   */
  async press(queryId: string, data: string): Promise<boolean> {
    const match = /^d:([0-9a-f]{8}):([sk])$/.exec(data)
    if (match === null) return false
    const [, id = '', which] = match
    const result = await this.options.answer(which === 's' ? 'send' : 'skip', id)
    await this.options.messenger.answer(queryId, result.ok ? undefined : (result.error ?? 'That did not work').slice(0, 190))
    // A refused press (already answered, or the agent moved on) still clears the buttons.
    if (!result.ok) {
      const shown = this.shown.get(id)
      if (shown !== undefined) {
        this.shown.delete(id)
        await this.options.messenger.edit(shown.messageId, `${proposalText(shown.proposal).split('\n\nOr tell')[0] ?? ''}\n\n${result.error ?? ''}`)
      }
    }
    return true
  }
}
