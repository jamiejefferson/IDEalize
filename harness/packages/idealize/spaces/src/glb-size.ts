/**
 * The size of a binary glTF, and a finish put back at its sketch's size.
 *
 * Meshy 7 retexture returned the test chair at twice its sketch's size
 * (16 Dec 2026: 2 m wide against 1 m), so a finish would not stand where its
 * sketch stood. The finish is wrapped in one parent node that scales and moves
 * it onto the sketch's box; its mesh and pictures are left as they came.
 * @module @idealize/spaces/glb-size
 */

/** A box in the file's own axes: its lowest and highest corner. */
export interface GlbBox {
  min: [number, number, number]
  max: [number, number, number]
}

interface GltfNode {
  children?: number[]
  mesh?: number
  matrix?: number[]
  translation?: number[]
  rotation?: number[]
  scale?: number[]
  name?: string
}
interface Gltf {
  scene?: number
  scenes?: { nodes?: number[] }[]
  nodes?: GltfNode[]
  meshes?: { primitives: { attributes: Record<string, number> }[] }[]
  accessors?: { min?: number[]; max?: number[] }[]
}

const JSON_CHUNK = 0x4e4f534a
const MAGIC = 0x46546c67

/** The JSON of a GLB, and where its chunk ends. */
function readGlb(bytes: Uint8Array): { gltf: Gltf; jsonEnd: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== MAGIC || view.getUint32(16, true) !== JSON_CHUNK) throw Error('That is not a GLB file.')
  const length = view.getUint32(12, true)
  if (20 + length > bytes.byteLength) throw Error('That GLB file is cut short.')
  return { gltf: JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length))) as Gltf, jsonEnd: 20 + length }
}

type Matrix = number[]
const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

/** Two column-major 4×4 matrices multiplied, a then b. */
function multiply(a: Matrix, b: Matrix): Matrix {
  const out = Array.from({ length: 16 }, () => 0)
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let k = 0; k < 4; k += 1) sum += (a[k * 4 + row] ?? 0) * (b[column * 4 + k] ?? 0)
      out[column * 4 + row] = sum
    }
  }
  return out
}

/** A node's own transform as a matrix. */
function local(node: GltfNode): Matrix {
  if (node.matrix?.length === 16) return node.matrix
  const [tx, ty, tz] = node.translation ?? [0, 0, 0]
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = node.scale ?? [1, 1, 1]
  const [qx, qy, qz, qw] = [x ?? 0, y ?? 0, z ?? 0, w ?? 1]
  const [ax, ay, az] = [sx ?? 1, sy ?? 1, sz ?? 1]
  return [
    (1 - 2 * (qy * qy + qz * qz)) * ax, 2 * (qx * qy + qz * qw) * ax, 2 * (qx * qz - qy * qw) * ax, 0,
    2 * (qx * qy - qz * qw) * ay, (1 - 2 * (qx * qx + qz * qz)) * ay, 2 * (qy * qz + qx * qw) * ay, 0,
    2 * (qx * qz + qy * qw) * az, 2 * (qy * qz - qx * qw) * az, (1 - 2 * (qx * qx + qy * qy)) * az, 0,
    tx ?? 0, ty ?? 0, tz ?? 0, 1,
  ]
}

/**
 * The box round everything a GLB's scene draws, from each mesh's listed
 * position bounds carried through its nodes.
 * @param bytes - the GLB.
 * @returns the box, or undefined when no mesh lists its bounds.
 */
export function glbBox(bytes: Uint8Array): GlbBox | undefined {
  const { gltf } = readGlb(bytes)
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  const visit = (index: number, parent: Matrix, depth: number): void => {
    const node = gltf.nodes?.[index]
    if (node === undefined || depth > 64) return
    const world = multiply(parent, local(node))
    for (const primitive of node.mesh === undefined ? [] : gltf.meshes?.[node.mesh]?.primitives ?? []) {
      const accessor = gltf.accessors?.[primitive.attributes['POSITION'] ?? -1]
      if (accessor?.min?.length !== 3 || accessor.max?.length !== 3) continue
      for (let corner = 0; corner < 8; corner += 1) {
        const point = [0, 1, 2].map(axis => ((corner >> axis) & 1) === 1 ? accessor.max?.[axis] ?? 0 : accessor.min?.[axis] ?? 0)
        for (let axis = 0; axis < 3; axis += 1) {
          const value = (world[axis] ?? 0) * (point[0] ?? 0) + (world[4 + axis] ?? 0) * (point[1] ?? 0)
            + (world[8 + axis] ?? 0) * (point[2] ?? 0) + (world[12 + axis] ?? 0)
          min[axis] = Math.min(min[axis] ?? Infinity, value)
          max[axis] = Math.max(max[axis] ?? -Infinity, value)
        }
      }
    }
    for (const child of node.children ?? []) visit(child, world, depth + 1)
  }
  for (const root of gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? []) visit(root, IDENTITY, 0)
  return min.every(Number.isFinite) ? { min, max } : undefined
}

/** The longest side of a box. */
export function longest(box: GlbBox): number {
  return Math.max(...[0, 1, 2].map(axis => (box.max[axis] ?? 0) - (box.min[axis] ?? 0)))
}

/**
 * A finish put back at its sketch's size and place: one new parent node
 * scales it by the ratio of their longest sides and moves its box onto the
 * sketch's. The rest of the file is kept byte for byte.
 * @param finish - the finished GLB.
 * @param sketch - the sketch it painted.
 * @returns the GLB to save, and the scale applied (1 when nothing changed or either file cannot be read).
 */
export function matchSize(finish: Uint8Array, sketch: Uint8Array): { bytes: Uint8Array; scale: number } {
  // A file this cannot read is saved as it came: the person has paid for it.
  const boxOf = (bytes: Uint8Array): GlbBox | undefined => { try { return glbBox(bytes) } catch { return undefined } }
  const from = boxOf(finish)
  const to = boxOf(sketch)
  if (from === undefined || to === undefined || longest(from) <= 0) return { bytes: finish, scale: 1 }
  const scale = longest(to) / longest(from)
  const centre = (box: GlbBox, axis: number): number => ((box.min[axis] ?? 0) + (box.max[axis] ?? 0)) / 2
  const translation = [0, 1, 2].map(axis => centre(to, axis) - scale * centre(from, axis))
  if (Math.abs(scale - 1) < 0.005 && translation.every(value => Math.abs(value) < longest(to) * 0.005)) return { bytes: finish, scale: 1 }
  const { gltf, jsonEnd } = readGlb(finish)
  const scene = gltf.scenes?.[gltf.scene ?? 0]
  if (scene === undefined) return { bytes: finish, scale: 1 }
  const nodes = gltf.nodes ?? []
  nodes.push({ name: 'Sketch size', scale: [scale, scale, scale], translation, children: scene.nodes ?? [] })
  gltf.nodes = nodes
  scene.nodes = [nodes.length - 1]
  // The JSON chunk is padded with spaces to four bytes, as the format asks.
  const text = new TextEncoder().encode(JSON.stringify(gltf))
  const padded = new Uint8Array(Math.ceil(text.byteLength / 4) * 4).fill(0x20)
  padded.set(text)
  const rest = finish.subarray(jsonEnd)
  const out = new Uint8Array(20 + padded.byteLength + rest.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, MAGIC, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, out.byteLength, true)
  view.setUint32(12, padded.byteLength, true)
  view.setUint32(16, JSON_CHUNK, true)
  out.set(padded, 20)
  out.set(rest, 20 + padded.byteLength)
  return { bytes: out, scale }
}
