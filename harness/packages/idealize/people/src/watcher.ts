/**
 * Watches for notes arriving from other people and raises one alert per
 * arrival. The alert is the whole of what happens: no chat is woken and
 * nothing is written where an agent reads.
 * @module @idealize/people/watcher
 */

import type { Note } from './api.ts'

/** What a {@link NoteWatcher} is built from. */
export interface NoteWatcherOptions {
  intervalMs: number
  /** @returns the unread notes, or undefined when nobody is signed in. */
  unread: () => Promise<Note[] | undefined>
  /**
   * @param id - a person's id.
   * @returns the name to show for them.
   */
  nameOf: (id: string) => Promise<string>
  /**
   * Put a line in front of the person.
   * @param title - who it is from.
   * @param body - what arrived.
   */
  alert: (title: string, body: string) => void
  /** @param count - how many notes are unread after a check. */
  onCount: (count: number) => void
  /** @param error - why a check failed. */
  onError: (error: unknown) => void
}

/** Longest stretch of a note quoted in an alert. */
const PREVIEW_LENGTH = 140

function preview(body: string): string {
  const line = body.replace(/\s+/g, ' ').trim()
  return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH - 1)}…` : line
}

/** Polls for unread notes while the plugin is composed. */
export class NoteWatcher {
  private readonly seen = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private running = false

  /** @param options - the reads, the alert and the pace. */
  constructor(private readonly options: NoteWatcherOptions) {}

  /** Check now, then on every interval until {@link stop}. */
  start(): void {
    if (this.running) return
    this.running = true
    void this.loop()
  }

  /** Stop checking. */
  stop(): void {
    this.running = false
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private async loop(): Promise<void> {
    await this.check()
    if (!this.running) return
    this.timer = setTimeout(() => { void this.loop() }, this.options.intervalMs)
  }

  /** One check: count what is unread and alert for what was not seen before. */
  async check(): Promise<void> {
    let notes: Note[] | undefined
    try {
      notes = await this.options.unread()
    } catch (error) {
      this.options.onError(error)
      return
    }
    if (notes === undefined) {
      this.seen.clear()
      this.options.onCount(0)
      return
    }
    this.options.onCount(notes.length)
    const fresh = notes.filter(note => !this.seen.has(note.id))
    for (const note of fresh) this.seen.add(note.id)
    const first = fresh[0]
    if (first === undefined) return
    const senders = new Set(fresh.map(note => note.sender))
    if (senders.size > 1) {
      this.options.alert(`${fresh.length} new notes from ${senders.size} people`, 'Open People to read them.')
      return
    }
    const name = await this.options.nameOf(first.sender)
    const what = fresh.length === 1 && first.file !== undefined ? 'a file' : 'a note'
    const title = first.viaAgent === undefined ? `${name} sent you ${what}` : `${name}'s agent ${first.viaAgent} sent you ${what}`
    this.options.alert(title, fresh.length === 1 ? preview(first.body) : `${fresh.length} new notes. Open People to read them.`)
  }
}
