/**
 * Proof run (not a vitest spec): measure each stage of a real saved place and
 * check the count read from its GLB against Blender's own count of the scene
 * it was exported from. Then record the stages in order and print what the
 * chat is told about the last one.
 *
 * SCENE names a folder the bridge's blender.py wrote, whose latest.json lists
 * its stages (spaces/proof/detail-scene.py makes one).
 *
 * Usage: SCENE=<folder> pnpm exec tsx packages/idealize/spaces/proof/measure-check.mts
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { measureGlb, weigh } from '../src/measure.ts'

const BLENDER = '/Applications/Blender.app/Contents/MacOS/Blender'
const folder = process.env.SCENE ?? ''
const here = dirname(fileURLToPath(import.meta.url))
const latest = JSON.parse(await readFile(join(folder, 'latest.json'), 'utf8')) as { stages: { stage: string; version: string | null }[] }
const scratch = await mkdtemp(join(tmpdir(), 'measure-check-'))
const failures: string[] = []
function check(claim: string, pass: boolean, detail: unknown): void {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${claim}: ${JSON.stringify(detail)}`)
  if (!pass) failures.push(claim)
}

const log = join(scratch, 'measures.jsonl')
let last: unknown
for (const { stage, version } of latest.stages) {
  if (version === null) continue
  const started = performance.now()
  const file = measureGlb(await readFile(join(folder, version, 'Scene.glb')))
  const ms = Math.round(performance.now() - started)
  const out = join(scratch, `${version}.json`)
  await promisify(execFile)(BLENDER, [
    '-b', join(folder, version, 'Scene.blend'), '--factory-startup', '--python-exit-code', '1',
    '--python', join(here, 'measure-count.py'), '--', out,
  ], { maxBuffer: 1 << 24 })
  const counted = JSON.parse(await readFile(out, 'utf8')) as { triangles: number; drawCalls: number; pictures: [string, number, number][] }
  const blenderMB = Math.round(counted.pictures.reduce((sum, [, width, height]) => sum + width * height * 4 * 4 / 3, 0) / 1e5) / 10
  check(`${stage}: triangles in the file match Blender's count`, file.triangles === counted.triangles, { file: file.triangles, blender: counted.triangles })
  check(`${stage}: draw calls in the file match Blender's materials per mesh`, file.drawCalls === counted.drawCalls, { file: file.drawCalls, blender: counted.drawCalls })
  check(`${stage}: picture memory matches the pictures Blender's materials use`, file.textureMB === blenderMB && file.unread === 0,
    { file: file.textureMB, blender: blenderMB, pictures: file.pictures, used: counted.pictures.length, unread: file.unread })
  check(`${stage}: measuring took under a second`, ms < 1000, { ms, fileMB: file.fileMB })
  last = await weigh(log, folder, version)
}
console.log('The chat is told:', JSON.stringify(last, null, 2))
const records = (await readFile(log, 'utf8')).trim().split('\n')
check('one record per stage', records.length === latest.stages.filter(one => one.version !== null).length, records.length)
if (failures.length > 0) {
  console.log(`\n${String(failures.length)} failed`)
  process.exit(1)
}
console.log('\nall passed')
