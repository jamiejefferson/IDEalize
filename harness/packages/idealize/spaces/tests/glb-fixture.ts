/** A made-up binary glTF for the 3D tests. */

/** A GLB of one mesh whose positions span min to max, under an optional parent transform, with a binary chunk after it. */
export function glb(min: number[], max: number[], parent: Record<string, unknown> = {}): Uint8Array {
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [1] }],
    nodes: [{ mesh: 0 }, { children: [0], ...parent }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ min, max, count: 3, type: 'VEC3', componentType: 5126 }],
  }
  const text = new TextEncoder().encode(JSON.stringify(json))
  const padded = new Uint8Array(Math.ceil(text.byteLength / 4) * 4).fill(0x20)
  padded.set(text)
  const bin = new Uint8Array([8, 0, 0, 0, 0x42, 0x49, 0x4e, 0x00, 1, 2, 3, 4, 5, 6, 7, 8])
  const out = new Uint8Array(20 + padded.byteLength + bin.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, out.byteLength, true)
  view.setUint32(12, padded.byteLength, true)
  view.setUint32(16, 0x4e4f534a, true)
  out.set(padded, 20)
  out.set(bin, 20 + padded.byteLength)
  return out
}
