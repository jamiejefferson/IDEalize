/**
 * The media composer's contract, stated in the strip's own stylesheet: the
 * strip names the model that makes the picture, so the one chat model allowed
 * beside it is the chip that says "Chat with". A plain model menu in that seat
 * would name a second model with nothing to tell them apart (JJ, 13 Sep 2026).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  fileURLToPath(new URL('../src/client/GenerationSettings.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, ' ')

/**
 * Every selector in the sheet, in source order.
 * @returns the trimmed selector texts.
 */
function selectors(): string[] {
  return [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)]
    .flatMap(([, list = '']) => list.split(',').map(value => value.trim()))
    .filter(value => !value.startsWith('@'))
}

describe('GenerationSettings.module.css', () => {
  it('retires a plain model menu wherever the strip renders', () => {
    const rule = selectors().find(value => value.includes('conversation.input.model'))
    expect(rule).toBeDefined()
    // Keyed on the strip's own presence, not on a blank chat: a media chat
    // with a hundred pictures in it needs the seat gone just as much.
    expect(rule).toContain('data-gen-settings-space')
    // The seat's wrapper carries an inline `display: contents`, so the rule
    // has to reach what the seat renders rather than the seat itself.
    // The brain chip says what its model is for, so it stays.
    expect(rule).toMatch(/> \*:not\(:global\(\[data-brain-chip\]\)\)$/)
    const body = /\[data-slot='conversation\.input\.model'\]\) > \*:not\(:global\(\[data-brain-chip\]\)\)\s*\{([^{}]*)\}/.exec(css)?.[1] ?? ''
    expect(body).toContain('display: none')
  })

  it('carries no generator control of its own', () => {
    expect(css).not.toContain('.generator')
  })
})
