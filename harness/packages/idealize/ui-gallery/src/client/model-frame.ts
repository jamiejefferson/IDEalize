/**
 * What the 3D view frames: which parts are the model and which are the set
 * around it, and how far back the camera stands to fit the model. Plain
 * numbers, so it is tested without a graphics context.
 * @module @idealize/ui-gallery/client/model-frame
 */

type Triple = readonly [number, number, number]

/** One part's axis-aligned box, in the scene's own units, Y up. */
export interface PartBox {
  readonly name: string
  readonly min: Triple
  readonly max: Triple
}

/** The names people and the 3D chat give the floor and the backdrop. */
const SET_NAME = /sweep|cyclorama|\bcyc\b|backdrop|floor|ground|horizon|skydome|\bstage\b/i
/** How many times larger than everything else a part must be to count as the set: lower for one named as it. */
const NAMED_SCALE = 1.5
const UNNAMED_SCALE = 3
/** A part thinner than this share of its longest side is a sheet. */
const SHEET = 0.05

const span = (box: Pick<PartBox, 'min' | 'max'>): Triple => [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]]
const diagonal = (box: Pick<PartBox, 'min' | 'max'>): number => Math.hypot(...span(box))

/**
 * The box around several parts.
 * @param boxes - the parts; never empty.
 * @returns their union.
 */
export function around(boxes: readonly PartBox[]): Pick<PartBox, 'min' | 'max'> {
  const edge = (side: 'min' | 'max', pick: (...values: number[]) => number): Triple =>
    [0, 1, 2].map(axis => pick(...boxes.map(box => box[side][axis] as number))) as unknown as Triple
  return { min: edge('min', Math.min), max: edge('max', Math.max) }
}

/** Whether one part is the set the others stand on or in. */
function isSet(box: PartBox, rest: readonly PartBox[]): boolean {
  const model = around(rest)
  const scale = diagonal(box) / Math.max(diagonal(model), Number.EPSILON)
  if (SET_NAME.test(box.name.replaceAll('_', ' '))) return scale >= NAMED_SCALE
  if (scale < UNNAMED_SCALE) return false
  const size = span(box)
  const sheet = Math.min(...size) < Math.max(...size) * SHEET
  const encloses = [0, 1, 2].every((axis) => {
    const centre = ((model.min[axis] as number) + (model.max[axis] as number)) / 2
    return centre > (box.min[axis] as number) && centre < (box.max[axis] as number)
  })
  return sheet || encloses
}

/**
 * The parts that are the set (a floor sheet, a backdrop, a room around the
 * model). A scene built for rendering often stands on a floor many times the
 * model's size, and framing both left the model a speck (JJ, 14 Dec 2026).
 * @param boxes - every part of the scene.
 * @returns the positions in `boxes` to leave out of the view; empty when nothing would remain.
 */
export function setPieces(boxes: readonly PartBox[]): ReadonlySet<number> {
  const order = boxes.map((_, index) => index).sort((left, right) => diagonal(boxes[right] as PartBox) - diagonal(boxes[left] as PartBox))
  const aside = new Set<number>()
  for (const index of order) {
    const rest = boxes.filter((_, other) => other !== index && !aside.has(other))
    if (rest.length === 0 || !isSet(boxes[index] as PartBox, rest)) break
    aside.add(index)
  }
  return aside
}

/** The space round the model that other things cover, in the host's pixels. */
export interface StageInset {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

/** Room left round the model, as a multiple of the closest fit. */
const MARGIN = 1.12

/**
 * How far from its centre the camera stands so the whole box shows in the free part of the stage.
 * @param corners - the box's corners relative to its centre, turned into the camera's axes (X right, Y up, Z towards it).
 * @param fov - the camera's vertical angle, in radians, over the whole height.
 * @param size - the stage, in pixels.
 * @param inset - what covers its edges.
 * @returns the distance.
 */
export function fitDistance(
  corners: readonly Triple[], fov: number, size: { readonly width: number; readonly height: number }, inset: StageInset,
): number {
  const half = Math.tan(fov / 2)
  const tall = half * Math.max(0.1, (size.height - inset.top - inset.bottom) / size.height)
  const wide = half * Math.max(0.1 * size.width, size.width - inset.left - inset.right) / size.height
  return MARGIN * Math.max(...corners.map(([x, y, z]) => z + Math.max(Math.abs(x) / wide, Math.abs(y) / tall)))
}
