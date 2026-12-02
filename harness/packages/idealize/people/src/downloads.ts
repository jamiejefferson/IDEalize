/**
 * Saving a received file to the person's Downloads folder.
 *
 * The name is one another person chose, so it is reduced to a plain file name
 * before it touches the disk, and an existing file is never replaced: a second
 * `brief.pdf` is saved as `brief (1).pdf`.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, parse } from 'node:path'

/** How many numbered names are tried before giving up. */
const ATTEMPTS = 200

/**
 * A name safe to create inside a folder: no path, no control characters, no leading dot.
 * @param name - the name the sender gave the file.
 * @returns the plain name, or `file` when nothing is left of it.
 */
export function plainName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\:]/g, ' ').replace(/^[.\s]+/, '').trim()
  return cleaned === '' ? 'file' : cleaned
}

/**
 * Save bytes into a folder under a name that is not taken.
 * @param folder - the folder to save into; made when missing.
 * @param name - the name the sender gave the file.
 * @param bytes - the file.
 * @returns the path the file was saved at.
 * @throws {Error} when every numbered name is taken, or the folder cannot be written.
 */
export async function saveInto(folder: string, name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  await mkdir(folder, { recursive: true })
  const { name: stem, ext } = parse(plainName(name))
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const path = join(folder, attempt === 0 ? `${stem}${ext}` : `${stem} (${attempt})${ext}`)
    try {
      // `wx` fails when the name exists, so nothing already saved is replaced.
      await writeFile(path, bytes, { flag: 'wx', mode: 0o644 })
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error(`no free name for ${stem}${ext} in ${folder}`)
}
