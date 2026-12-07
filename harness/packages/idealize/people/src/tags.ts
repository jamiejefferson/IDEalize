/**
 * Tags — the `@name` a person or an agent writes to mean someone in People.
 * A tag is one word, so a name with spaces is tagged by its first word when
 * nobody else shares it, and by the whole name run together otherwise.
 * @module @idealize/people/tags
 */

/** What a tag is matched against. */
export interface Tagged {
  id: string
  name: string
}

const fold = (text: string): string => text.trim().toLowerCase()
const joined = (name: string): string => fold(name).replace(/\s+/g, '')
const first = (name: string): string => fold(name).split(/\s+/, 1).join('')

/**
 * The tag to show for a person: their first name when it is theirs alone, the whole name run together otherwise.
 * @param person - whose tag.
 * @param people - everyone a tag could mean.
 * @returns the tag, without the `@`.
 */
export function tagOf(person: Tagged, people: readonly Tagged[]): string {
  const word = first(person.name)
  const shared = people.some(other => other.id !== person.id && (first(other.name) === word || joined(other.name) === word))
  const spelled = person.name.trim().split(/\s+/)
  return (shared ? spelled : spelled.slice(0, 1)).join('')
}

/**
 * Who a tag or a name means. The whole name wins, then the name run together, then a first name only one person has.
 * @param said - `@TJ`, `TJ`, `tj smith` or `TJSmith`.
 * @param people - everyone it could mean.
 * @returns the people it means: one when it is clear, several when a first name is shared, none when nobody matches.
 */
export function findTagged<T extends Tagged>(said: string, people: readonly T[]): T[] {
  const wanted = fold(said.replace(/^@/, ''))
  if (wanted === '') return []
  const whole = people.filter(person => fold(person.name) === wanted)
  if (whole.length > 0) return whole
  const run = people.filter(person => joined(person.name) === wanted)
  if (run.length > 0) return run
  return people.filter(person => first(person.name) === wanted)
}
