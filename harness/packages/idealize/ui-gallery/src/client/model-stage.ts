/**
 * The 3D view's stage: one self-contained GLB, framed on the model itself,
 * turned by dragging, with the part under a click reported to the view.
 * @module @idealize/ui-gallery/client/model-stage
 */

import {
  AmbientLight, AnimationMixer, Box3, CanvasTexture, DirectionalLight, Euler, Group, LoadingManager, Matrix4, Mesh,
  MeshBasicMaterial, NoBlending, NormalBlending, OrthographicCamera, PerspectiveCamera, Plane, PlaneGeometry,
  PMREMGenerator, Quaternion, Raycaster, Scene, ShaderMaterial, Texture, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget,
  ACESFilmicToneMapping, Color, EquirectangularReflectionMapping, FloatType, PCFSoftShadowMap,
} from 'three'
import type { DataTexture } from 'three'
import type { Material, Object3D } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js'
import { around, fitDistance, setPieces } from './model-frame.ts'
import type { PartBox, StageInset } from './model-frame.ts'
import type { PartSpot } from './model-notes.ts'

const FOV = 30
/** The angle a model first shows from: a little above, off one corner. */
const OPENING = new Vector3(-1, 0.5, 1.5).normalize()

/** Parts an Inside view takes away: the roof, the walls on the camera's side, and what sits in those walls. */
const ROOF = /roof|ceiling|chimney|eaves?|gutter/i
const WALL = /wall/i
const IN_WALL = /window|door|glass|frame|sill|shutter|pane/i

/** A block holding the place of an item still to come, with the item's size in metres (width, depth, height). */
export interface StageSpot {
  readonly part: string
  /** The middle of its top, where its name is shown. */
  readonly at: PartSpot
  readonly size: readonly [number, number, number]
}

/** Where a kept model came from, as Blender saved it with the model. */
export interface StageReceipt {
  readonly name: string
  readonly source: string
  readonly makers: readonly string[]
  readonly licence: string
  readonly credit: string | null
  /** What a sketched shape cost, when it is one: `$0.10`, or an empty string when its price was not known. */
  readonly paid?: string
}
/** A model kept in the scene, by its part name. */
export interface StageModel {
  readonly part: string
  readonly receipt: StageReceipt
}
/** A library surface on one part, as Blender saved it with the part. */
export interface StageSurface {
  readonly part: string
  /** The surface's id in the library. */
  readonly id: string
  readonly name: string
}
/** The library light setting a place is lit by, as Blender saved it with the scene. */
export interface StageLight {
  readonly id: string
  readonly name: string
}
const detailOf = (value: unknown): { id: string; name: string } | undefined => {
  if (typeof value !== 'string') return undefined
  try {
    const { id, name } = JSON.parse(value) as { id?: unknown; name?: unknown }
    return typeof id === 'string' && typeof name === 'string' ? { id, name } : undefined
  } catch {
    return undefined
  }
}
/**
 * The sun in a light setting's picture: the pixels far brighter than the sky, which are dimmed to the sky's
 * level so the sun's light can come back as a light that casts shadows. Together they give the place the
 * same light as the picture alone, which is how Blender lights it. A picture with no sun gives undefined.
 */
export function takeSun(picture: { width: number; height: number; data: Float32Array }):
  { direction: Vector3; colour: Color; strength: number } | undefined {
  const { width, height, data } = picture
  const glow = (at: number): number => 0.2126 * (data[at * 4] ?? 0) + 0.7152 * (data[at * 4 + 1] ?? 0) + 0.0722 * (data[at * 4 + 2] ?? 0)
  // The sky's middle brightness, from every seventh pixel.
  const sample: number[] = []
  for (let at = 0; at < width * height; at += 7) sample.push(glow(at))
  sample.sort((a, b) => a - b)
  const cut = Math.max(1, 30 * (sample[Math.floor(sample.length / 2)] ?? 0))
  const direction = new Vector3()
  const colour = new Color(0, 0, 0)
  let strength = 0
  for (let at = 0; at < width * height; at += 1) {
    const bright = glow(at)
    if (bright <= cut) continue
    const row = Math.floor(at / width)
    const up = (0.5 - (row + 0.5) / height) * Math.PI
    const round = ((at % width + 0.5) / width - 0.5) * 2 * Math.PI
    // Each pixel's share of the sky; three reads a picture's top row as straight up.
    const share = Math.cos(up) * (2 * Math.PI / width) * (Math.PI / height)
    const spare = (bright - cut) * share
    direction.addScaledVector(new Vector3(Math.cos(up) * Math.cos(round), Math.sin(up), Math.cos(up) * Math.sin(round)), spare)
    colour.r += (data[at * 4] ?? 0) * (1 - cut / bright) * share
    colour.g += (data[at * 4 + 1] ?? 0) * (1 - cut / bright) * share
    colour.b += (data[at * 4 + 2] ?? 0) * (1 - cut / bright) * share
    strength += spare
    for (let channel = 0; channel < 3; channel += 1) data[at * 4 + channel] = (data[at * 4 + channel] ?? 0) * cut / bright
  }
  // Less than a tenth of the light is no sun worth a shadow, as at dusk.
  if (strength < 0.5 || direction.lengthSq() === 0) return undefined
  const most = Math.max(colour.r, colour.g, colour.b)
  return { direction: direction.normalize(), colour: new Color(colour.r / most, colour.g / most, colour.b / most), strength }
}
/** The anchor name of a model tried in the view, for `place`. */
export const TRIAL = '\u0000trial'
/** Where a model tried in the view would go in Blender: a spot it fills, or a floor point (Blender's axes) and a turn in degrees. */
export type TrialPlace = { readonly fit: string } | { readonly at: readonly number[]; readonly turn: number }

/** Where the camera stands, apart from the model's size, so the next version of a model opens at the same angle. */
export interface StagePose {
  readonly direction: readonly number[]
  /** The distance as a multiple of the fitted one. */
  readonly zoom: number
}

/** A spot of the stage as fractions of its box; `behind` when the part faces away. */
export interface StagePoint {
  readonly x: number
  readonly y: number
  readonly behind: boolean
}

/** What a stage needs from the view it stands in. */
export interface StageOptions {
  /** Whether the stage draws its own ground; off where a backdrop already has one. */
  readonly ground: boolean
  readonly inset: StageInset
  readonly pose?: StagePose | undefined
  /** A part was pressed, or the space round the model (null). */
  readonly onPick: (picked: { readonly part: string; readonly at: PartSpot } | null) => void
  /** The picture changed, so anything pinned to a part has moved. */
  readonly onDraw: () => void
  /** Whether a spot may be dragged now. */
  readonly canMove?: () => boolean
  /** A spot was dragged to a new place: its position in Blender's axes. */
  readonly onMove?: (part: string, at: readonly number[]) => void
}

const vertex = 'varying vec2 at; void main() { at = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }'

/** Any CSS colour as the red, green and blue the screen shows. */
function screenColour(value: string): Vector3 {
  const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (pen === null) return new Vector3(0, 0, 0)
  pen.fillStyle = value
  pen.fillRect(0, 0, 1, 1)
  const [red = 0, green = 0, blue = 0] = pen.getImageData(0, 0, 1, 1).data
  return new Vector3(red / 255, green / 255, blue / 255)
}

/** A soft dark pool under the model, so it stands on something. */
function contactShadow(): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 256
  const pen = canvas.getContext('2d')
  if (pen !== null) {
    const pool = pen.createRadialGradient(128, 128, 10, 128, 128, 128)
    pool.addColorStop(0, 'rgba(0,0,0,.8)')
    pool.addColorStop(0.6, 'rgba(0,0,0,.42)')
    pool.addColorStop(1, 'rgba(0,0,0,0)')
    pen.fillStyle = pool
    pen.fillRect(0, 0, 256, 256)
  }
  return new CanvasTexture(canvas)
}

/** The GLB's bytes, checked: whole, and reading nothing from outside itself. */
function checked(bytes: ArrayBuffer): ArrayBuffer {
  const header = new DataView(bytes)
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(8, true) !== bytes.byteLength) throw Error('Invalid GLB')
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, header.getUint32(12, true)))) as {
    images?: { uri?: string }[]
    buffers?: { uri?: string }[]
  }
  if ([...(json.images ?? []), ...(json.buffers ?? [])].some(item => item.uri !== undefined)) throw Error('External resource')
  return bytes
}

/**
 * The object a press means. A part with several materials arrives as several
 * meshes under one named object, and Blender knows only that object. A kept
 * model is one part however many pieces it holds.
 */
function partOf(mesh: Object3D): Object3D {
  let named: Object3D | undefined
  for (let node: Object3D | null = mesh; node !== null; node = node.parent) {
    if (node.userData.idealize_receipt !== undefined) return node
    if (named === undefined && node.userData.name !== undefined) named = node
  }
  return named ?? mesh
}

function receiptOf(node: Object3D): StageReceipt | undefined {
  const text: unknown = node.userData.idealize_receipt
  if (typeof text !== 'string') return undefined
  try {
    const value = JSON.parse(text) as Partial<StageReceipt>
    if (typeof value.name !== 'string' || typeof value.source !== 'string') return undefined
    return {
      name: value.name, source: value.source, makers: Array.isArray(value.makers) ? value.makers.map(String) : [],
      licence: typeof value.licence === 'string' ? value.licence : '', credit: typeof value.credit === 'string' ? value.credit : null,
      ...(value as { library?: unknown }).library === 'sketch' ? { paid: String((value as { price?: unknown }).price ?? '') } : {},
    }
  } catch {
    return undefined
  }
}

/** A part's own box, in its own axes, so a turned block keeps its width and depth. */
function ownBox(node: Object3D, meshes: readonly Mesh[]): Box3 {
  const back = node.matrixWorld.clone().invert()
  return meshes.reduce((all, mesh) => {
    mesh.geometry.computeBoundingBox()
    const box = (mesh.geometry.boundingBox ?? new Box3()).clone().applyMatrix4(new Matrix4().multiplyMatrices(back, mesh.matrixWorld))
    return all.union(box)
  }, new Box3())
}

/** How far a model's size may be from the library's before it is taken as a mistake and corrected, as in Blender. */
const WRONG_SIZE = 1.5

function labelOf(node: Object3D): string {
  return [node.userData.name || node.name || 'Mesh', node.userData.idealize_id].filter(Boolean).join(' · ')
}

/**
 * Put a GLB on the stage.
 * @param host - the box the stage fills.
 * @param file - the model.
 * @param options - the ground, what covers the edges, and what to report.
 * @returns the stage's controls and teardown.
 */
/** One renderer for every shape picture, made on first use: a window allows few drawing contexts. */
let painter: WebGLRenderer | undefined

/**
 * A picture of one model on its own, from the angle the stage opens on, for a
 * tray tile. Shapes from a sketch carry no surface, so they show plain grey.
 * @param bytes - the model's GLB.
 * @param size - the picture's width and height in pixels.
 * @returns a PNG data address.
 */
export async function snapshotModel(bytes: ArrayBuffer, size = 168): Promise<string> {
  const manager = new LoadingManager().setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw Error('External resource')
    return url
  })
  const { scene: model } = await new GLTFLoader(manager).parseAsync(checked(bytes), '')
  painter ??= new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
  painter.setPixelRatio(1)
  painter.setSize(size, size, false)
  painter.toneMapping = ACESFilmicToneMapping
  const scene = new Scene()
  const generator = new PMREMGenerator(painter)
  const room = new RoomEnvironment()
  const surroundings = generator.fromScene(room, 0.04)
  room.dispose()
  generator.dispose()
  scene.environment = surroundings.texture
  const light = new DirectionalLight(0xfff8ea, 2)
  light.position.set(2, 4, 3)
  scene.add(model, light, new AmbientLight(0xffffff, 0.2))
  model.updateMatrixWorld(true)
  const box = new Box3().setFromObject(model)
  const centre = box.getCenter(new Vector3())
  const radius = Math.max(box.getSize(new Vector3()).length() / 2, 0.001)
  const camera = new PerspectiveCamera(FOV, 1, radius / 100, radius * 100)
  camera.position.copy(centre).addScaledVector(OPENING, radius / Math.sin((FOV / 2) * Math.PI / 180) * 1.05)
  camera.lookAt(centre)
  painter.setClearColor(0x000000, 0)
  painter.clear()
  painter.render(scene, camera)
  const picture = painter.domElement.toDataURL('image/png')
  surroundings.dispose()
  model.traverse((node) => {
    if (!(node instanceof Mesh)) return
    node.geometry.dispose()
    for (const material of ([] as Material[]).concat(node.material as Material | Material[])) material.dispose()
  })
  return picture
}

export async function mountModel(host: HTMLElement, file: File, options: StageOptions) {
  const bytes = checked(await file.arrayBuffer())
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('')
  const manager = new LoadingManager().setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw Error('External resource')
    return url
  })
  const { scene: model, animations } = await new GLTFLoader(manager).parseAsync(bytes, '')
  const mixer = new AnimationMixer(model)
  const duration = Math.max(0, ...animations.map(clip => clip.duration))
  for (const clip of animations) mixer.clipAction(clip).play()
  mixer.setTime(0)

  // ── The model, apart from the set it stands in ─────────────────────────
  model.updateMatrixWorld(true)
  const meshes: Mesh[] = []
  model.traverse((node) => { if (node instanceof Mesh) meshes.push(node as Mesh) })
  const boxes = meshes.map((mesh): PartBox => {
    const box = new Box3().setFromObject(mesh)
    return { name: labelOf(partOf(mesh)), min: box.min.toArray(), max: box.max.toArray() }
  })
  if (boxes.length === 0) throw Error('Empty model')
  const aside = setPieces(boxes)
  const shown = meshes.filter((_, index) => !aside.has(index))
  for (const index of aside) (meshes[index] as Mesh).visible = false
  const extent = around(boxes.filter((_, index) => !aside.has(index)))
  const low = new Vector3(...extent.min)
  const high = new Vector3(...extent.max)
  const centre = low.clone().add(high).multiplyScalar(0.5)
  const whole = high.clone().sub(low)
  const radius = whole.length() / 2
  /** The box the camera frames: the whole subject, or the one part looked at closely. */
  let size = whole.clone()
  if (!Number.isFinite(radius) || radius <= 0) throw Error('Empty model')

  // ── Spots, and what Inside takes away ──────────────────────────────────
  const boxOf = new Map(meshes.map((mesh, index) => {
    const one = boxes[index] as PartBox
    return [mesh, new Box3(new Vector3(...one.min), new Vector3(...one.max))] as const
  }))
  const isSpot = (mesh: Mesh): boolean => Boolean(partOf(mesh).userData.idealize_spot)
  const parts = new Map<string, Mesh[]>()
  for (const mesh of shown.filter(isSpot)) parts.set(labelOf(partOf(mesh)), [...parts.get(labelOf(partOf(mesh))) ?? [], mesh])
  const spotNodes = new Map([...parts].map(([part, list]) => [part, partOf(list[0] as Mesh)]))
  const spots = [...parts].map(([part, list]): StageSpot => {
    const node = partOf(list[0] as Mesh)
    const box = ownBox(node, list)
    const extent = box.getSize(new Vector3())
    return {
      part,
      at: { point: [(box.min.x + box.max.x) / 2, box.max.y, (box.min.z + box.max.z) / 2], normal: [0, 1, 0] },
      size: [extent.x, extent.z, extent.y],
    }
  })
  const models: StageModel[] = []
  model.traverse((node) => {
    const receipt = receiptOf(node)
    if (receipt !== undefined) models.push({ part: labelOf(node), receipt })
  })
  const surfaces: StageSurface[] = []
  model.traverse((node) => {
    const detail = detailOf(node.userData.idealize_surface)
    if (detail !== undefined && !surfaces.some(one => one.part === labelOf(node))) surfaces.push({ part: labelOf(node), ...detail })
  })
  const lit: StageLight | undefined = detailOf(model.userData.idealize_light)
  const plain = shown.filter(mesh => !isSpot(mesh))
  const named = (pattern: RegExp) => plain.filter(mesh => pattern.test(labelOf(partOf(mesh))))
  const roofs = named(ROOF)
  const walls = named(WALL).filter((mesh) => {
    const extent = (boxOf.get(mesh) ?? new Box3()).getSize(new Vector3())
    return Math.min(extent.x, extent.z) < 0.3 * Math.max(extent.x, extent.z)
  })
  const inWalls = named(IN_WALL)
  // The walls are measured from their own middle: a garden or a plot round a building moves the middle of the place.
  const enclosure = walls.reduce((all, mesh) => all.union(boxOf.get(mesh) ?? new Box3()), new Box3())
  const middle = enclosure.isEmpty() ? centre : enclosure.getCenter(new Vector3())
  const span = enclosure.isEmpty() ? 0 : Math.max(...enclosure.getSize(new Vector3()).toArray().filter((_, axis) => axis !== 1)) / 2
  let opened = false
  /** With Inside on, hide the roof and the walls between the camera and the middle of the place. */
  const open = (): void => {
    for (const mesh of [...roofs, ...walls, ...inWalls]) mesh.visible = true
    if (!opened) return
    const toward = camera.position.clone().sub(middle).setY(0).normalize()
    const gone: Box3[] = []
    for (const mesh of roofs) mesh.visible = false
    for (const mesh of walls) {
      const box = boxOf.get(mesh) ?? new Box3()
      const off = box.getCenter(new Vector3()).sub(middle).setY(0)
      if (off.length() > span * 0.2 && off.normalize().dot(toward) > 0.25) {
        mesh.visible = false
        gone.push(box.clone().expandByScalar(0.2))
      }
    }
    for (const mesh of inWalls) {
      const point = (boxOf.get(mesh) ?? new Box3()).getCenter(new Vector3())
      if (gone.some(box => box.containsPoint(point))) mesh.visible = false
    }
  }

  // ── Light, ground and camera ───────────────────────────────────────────
  const renderer = new WebGLRenderer({ antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
  renderer.toneMapping = ACESFilmicToneMapping
  renderer.autoClear = false
  // Only a light setting's sun casts shadows; the studio light does not.
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFSoftShadowMap
  for (const mesh of meshes) mesh.castShadow = mesh.receiveShadow = true
  const canvas = renderer.domElement
  const scene = new Scene()
  const generator = new PMREMGenerator(renderer)
  const room = new RoomEnvironment()
  const surroundings = generator.fromScene(room, 0.04)
  room.dispose()
  generator.dispose()
  scene.environment = surroundings.texture
  const light = new DirectionalLight(0xfff8ea, 2)
  light.position.set(2, 4, 3)
  const ambient = new AmbientLight(0xffffff, 0.2)
  scene.add(model, light, ambient)
  /** The library light setting, once loaded; Blender lights the place with it alone, so the view does too. */
  let sky: WebGLRenderTarget | undefined
  /** The light setting's sun, which casts the shadows the picture alone cannot. */
  const sun = new DirectionalLight(0xffffff, 0)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048)
  sun.shadow.bias = -0.0005
  sun.shadow.normalBias = radius * 0.004
  sun.shadow.radius = 3
  sun.visible = false
  sun.target.position.copy(centre)
  scene.add(sun, sun.target)

  const pool = new Mesh(
    new PlaneGeometry(whole.x * 1.35 || radius, whole.z * 1.35 || radius),
    new MeshBasicMaterial({ map: contactShadow(), transparent: true, depthWrite: false }),
  )
  pool.rotation.x = -Math.PI / 2
  pool.position.set(centre.x, low.y - radius * 0.002, centre.z)
  scene.add(pool)
  const reach = radius * 14
  const ground = new Mesh(new PlaneGeometry(reach * 2, reach * 2), new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { ink: { value: screenColour(getComputedStyle(host).color) }, cells: { value: 84 } },
    vertexShader: vertex,
    fragmentShader: `varying vec2 at; uniform vec3 ink; uniform float cells;
      void main() {
        vec2 cell = at * cells; vec2 line = abs(fract(cell - 0.5) - 0.5) / fwidth(cell);
        float strength = (1.0 - min(min(line.x, line.y), 1.0)) * (1.0 - smoothstep(0.05, 0.95, length(at - 0.5) * 2.0));
        gl_FragColor = vec4(ink, strength * 0.3);
      }`,
  }))
  ground.rotation.x = -Math.PI / 2
  ground.position.set(centre.x, low.y - radius * 0.004, centre.z)
  ground.visible = options.ground
  scene.add(ground)

  const camera = new PerspectiveCamera(FOV, 1, radius / 100, radius * 300)
  const orbit = new OrbitControls(camera, canvas)
  orbit.enablePan = false
  orbit.minDistance = radius * 0.4
  orbit.maxDistance = radius * 40
  orbit.target.copy(centre)

  // ── The outline round a chosen part ────────────────────────────────────
  const mask = new WebGLRenderTarget(1, 1, { samples: 4 })
  const dark = new MeshBasicMaterial({ color: 0x000000, blending: NoBlending })
  const bright = new MeshBasicMaterial({ color: 0xffffff, blending: NoBlending })
  const outline = new ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: NormalBlending,
    uniforms: { mask: { value: mask.texture }, step: { value: new Vector2() }, ink: { value: new Vector3() } },
    vertexShader: vertex,
    fragmentShader: `varying vec2 at; uniform sampler2D mask; uniform vec2 step; uniform vec3 ink;
      void main() {
        float inside = texture2D(mask, at).r; float near = inside;
        for (int i = 0; i < 24; i++) { float turn = float(i) * 0.2618; near = max(near, texture2D(mask, at + vec2(cos(turn), sin(turn)) * step).r); }
        gl_FragColor = vec4(ink, max(near - inside, inside * 0.22));
      }`,
  })
  const sheet = new Scene()
  sheet.add(new Mesh(new PlaneGeometry(2, 2), outline))
  const flat = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
  let chosen: ReadonlySet<Mesh> = new Set()
  /** A model tried in the view only; Blender never hears of it. */
  let trial: Group | undefined
  let trialMeshes: Mesh[] = []
  /** The blue block a model on trial stands in, hidden here while it is tried. */
  let stoodIn: Mesh[] = []

  const drawOutline = (): void => {
    const own = new Map<Mesh, Material | Material[]>()
    for (const mesh of [...shown, ...trialMeshes]) {
      own.set(mesh, mesh.material)
      mesh.material = chosen.has(mesh) ? bright : dark
    }
    const [poolShown, groundShown] = [pool.visible, ground.visible]
    pool.visible = ground.visible = false
    const tone = renderer.toneMapping
    renderer.toneMapping = 0
    renderer.setRenderTarget(mask)
    renderer.clear()
    renderer.render(scene, camera)
    renderer.setRenderTarget(null)
    renderer.toneMapping = tone
    pool.visible = poolShown
    ground.visible = groundShown
    for (const [mesh, material] of own) mesh.material = material
    renderer.render(sheet, flat)
  }
  /** A finish shown beside its sketch: the sketch left of the line, the finish right of it, through one camera. */
  let other: Object3D | undefined
  /** Where the line stands, as a share of the stage's width. */
  let split = 0.5
  const render = (): void => {
    open()
    renderer.clear()
    if (other === undefined) {
      renderer.render(scene, camera)
      if (chosen.size > 0) drawOutline()
    } else {
      const width = Math.max(1, host.clientWidth)
      const height = Math.max(1, host.clientHeight)
      const line = Math.round(width * split)
      renderer.setScissorTest(true)
      for (const [x, wide, sketch] of [[0, line, true], [line, width - line, false]] as const) {
        if (wide <= 0) continue
        model.visible = sketch
        other.visible = !sketch
        renderer.setScissor(x, 0, wide, height)
        renderer.render(scene, camera)
      }
      renderer.setScissorTest(false)
      model.visible = true
      other.visible = false
    }
    options.onDraw()
  }

  // ── Framing ────────────────────────────────────────────────────────────
  let inset = options.inset
  let box = { width: 1, height: 1 }
  const fitted = (direction: Vector3): number => {
    const probe = new PerspectiveCamera()
    probe.position.copy(direction)
    probe.lookAt(0, 0, 0)
    const turn = probe.quaternion.clone().invert()
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(corner => new Vector3(
      (corner & 1 ? 0.5 : -0.5) * size.x, (corner & 2 ? 0.5 : -0.5) * size.y, (corner & 4 ? 0.5 : -0.5) * size.z,
    ).applyQuaternion(turn).toArray())
    return fitDistance(corners, FOV * Math.PI / 180, box, inset)
  }
  const pose = (): StagePose => {
    const from = camera.position.clone().sub(orbit.target)
    const direction = from.clone().normalize()
    return { direction: direction.toArray(), zoom: from.length() / fitted(direction) }
  }
  const stand = (next: StagePose): void => {
    const direction = new Vector3().fromArray([...next.direction]).normalize()
    camera.position.copy(orbit.target).addScaledVector(direction, fitted(direction) * next.zoom)
    orbit.update()
    render()
  }
  const measure = (): void => {
    box = { width: Math.max(1, host.clientWidth), height: Math.max(1, host.clientHeight) }
    renderer.setSize(box.width, box.height, false)
    const pixels = renderer.getDrawingBufferSize(new Vector2())
    mask.setSize(pixels.x, pixels.y)
    const line = 2.5 * renderer.getPixelRatio()
    ;(outline.uniforms.step as { value: Vector2 }).value.set(line / pixels.x, line / pixels.y)
    camera.aspect = box.width / box.height
    // The model stands in the middle of what nothing covers.
    camera.setViewOffset(
      box.width, box.height, (inset.right - inset.left) / 2, (inset.bottom - inset.top) / 2, box.width, box.height,
    )
    camera.updateProjectionMatrix()
  }
  const opening: StagePose = { direction: OPENING.toArray(), zoom: 1 }
  /** Frame the whole subject, or one part of it, from where the camera looks now. */
  const focus = (part: string): void => {
    const parts = part === '' ? [] : shown.filter(mesh => labelOf(partOf(mesh)) === part)
    const box = parts.reduce((all, mesh) => all.union(new Box3().setFromObject(mesh)), new Box3())
    const direction = camera.position.clone().sub(orbit.target).normalize()
    if (parts.length === 0 || box.isEmpty()) {
      size = whole.clone()
      orbit.target.copy(centre)
    } else {
      size = box.getSize(new Vector3())
      box.getCenter(orbit.target)
    }
    orbit.minDistance = (size.length() / 2) * 0.4
    camera.position.copy(orbit.target).addScaledVector(direction, fitted(direction))
    orbit.update()
    render()
  }
  measure()
  stand(options.pose ?? opening)
  orbit.addEventListener('change', render)
  const reframe = (next: StageInset): void => {
    const held = pose()
    inset = next
    measure()
    stand(held)
  }
  const observer = new ResizeObserver(() => { reframe(inset) })
  observer.observe(host)
  host.append(canvas)

  // ── Pressing a part ────────────────────────────────────────────────────
  const ray = new Raycaster()
  const aim = (event: PointerEvent): void => {
    const area = canvas.getBoundingClientRect()
    ray.setFromCamera(new Vector2(
      (2 * (event.clientX - area.left)) / area.width - 1, 1 - (2 * (event.clientY - area.top)) / area.height,
    ), camera)
  }
  let down: PointerEvent | undefined
  canvas.onpointerdown = (event) => { down = event }
  // ── Dragging a spot along the floor it stands on ───────────────────────
  // Heard before the orbit, which would otherwise turn the view.
  /** The spot being dragged: the floor plane it slides on, where the press began, and the pointer. */
  interface Drag { node: Object3D; plane: Plane; from: Vector3; start: Vector3; moved: boolean; pointer: number; x: number; y: number }
  let drag: Drag | undefined
  canvas.addEventListener('pointerdown', (event) => {
    if (options.canMove?.() !== true || event.button !== 0) return
    aim(event)
    const hit = ray.intersectObjects(shown.filter(mesh => mesh.visible), false)[0]
    if (hit === undefined || !isSpot(hit.object as Mesh)) return
    const node = partOf(hit.object)
    const plane = new Plane(new Vector3(0, 1, 0), -hit.point.y)
    const start = node.getWorldPosition(new Vector3())
    drag = { node, plane, from: hit.point.clone(), start, moved: false, pointer: event.pointerId, x: event.clientX, y: event.clientY }
    orbit.enabled = false
  }, { capture: true })
  canvas.addEventListener('pointermove', (event) => {
    if (drag === undefined || event.pointerId !== drag.pointer) return
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4) return
    drag.moved = true
    aim(event)
    const point = ray.ray.intersectPlane(drag.plane, new Vector3())
    if (point === null) return
    const world = drag.start.clone().add(point.sub(drag.from))
    drag.node.position.copy(drag.node.parent === null ? world : drag.node.parent.worldToLocal(world))
    drag.node.updateMatrixWorld(true)
    render()
  })
  const letGo = (event: PointerEvent): void => {
    if (drag === undefined || event.pointerId !== drag.pointer) return
    const { node, moved } = drag
    drag = undefined
    orbit.enabled = true
    if (!moved) return
    const label = labelOf(node)
    for (const mesh of parts.get(label) ?? []) boxOf.set(mesh, new Box3().setFromObject(mesh))
    // glTF stands Y up; Blender stands Z up.
    options.onMove?.(label, [node.position.x, -node.position.z, node.position.y])
  }
  canvas.addEventListener('pointerup', letGo)
  canvas.addEventListener('pointercancel', letGo)
  canvas.onpointerup = (event) => {
    if (down === undefined || Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) > 4) return
    aim(event)
    const hit = ray.intersectObjects(shown.filter(mesh => mesh.visible), false)[0]
    if (hit === undefined) {
      options.onPick(null)
      return
    }
    const node = partOf(hit.object)
    const facing = (hit.face?.normal ?? new Vector3(0, 1, 0)).clone().transformDirection(hit.object.matrixWorld)
    const inverse = node.matrixWorld.clone().invert()
    options.onPick({
      part: labelOf(node),
      at: { point: hit.point.clone().applyMatrix4(inverse).toArray(), normal: facing.transformDirection(inverse).toArray() },
    })
  }

  // ── Trying a model in the view ─────────────────────────────────────────
  const clearTrial = (): void => {
    if (trial === undefined) return
    scene.remove(trial)
    for (const mesh of trialMeshes) {
      mesh.geometry.dispose()
      for (const material of [mesh.material].flat()) {
        for (const value of Object.values(material) as unknown[]) if (value instanceof Texture) value.dispose()
        material.dispose()
      }
    }
    trial = undefined
    trialMeshes = []
    for (const mesh of stoodIn) mesh.visible = true
    stoodIn = []
    chosen = new Set()
    render()
  }
  /** The floor under the middle of the place: the top of whatever stands there, apart from spots and roofs. */
  const floorPoint = (): Vector3 => {
    const down = new Raycaster(new Vector3(middle.x, high.y + radius, middle.z), new Vector3(0, -1, 0))
    const floor = down.intersectObjects(plain.filter(mesh => mesh.visible && !roofs.includes(mesh)), false)[0]
    return new Vector3(middle.x, floor?.point.y ?? low.y, middle.z)
  }
  /**
   * Show a model in the view only, at its listed size, filling a spot or standing in the middle of the place.
   * @param bytes - the model's GLB.
   * @param listed - its size in metres as the library lists it.
   * @param spot - the spot it would fill.
   * @returns where Blender would put it if it is kept.
   */
  const tryModel = async (bytes: ArrayBuffer, listed: readonly number[], spot?: string): Promise<TrialPlace> => {
    const { scene: loaded } = await new GLTFLoader(manager).parseAsync(checked(bytes), '')
    clearTrial()
    const holder = new Group()
    const inner = new Group()
    holder.add(inner)
    inner.add(loaded)
    loaded.updateMatrixWorld(true)
    const found = new Box3().setFromObject(loaded)
    const extent = found.getSize(new Vector3())
    // Stand it on its middle, at the size the library lists when the file is far from it.
    inner.position.set(-(found.min.x + found.max.x) / 2, -found.min.y, -(found.min.z + found.max.z) / 2)
    // A sketch has no listed size: it stands at the size it was made.
    const ratio = listed.length === 0 ? 1 : Math.max(...listed) / Math.max(extent.x, extent.y, extent.z, Number.EPSILON)
    let scale = ratio > WRONG_SIZE || ratio < 1 / WRONG_SIZE ? ratio : 1
    let place: TrialPlace
    const node = spot === undefined ? undefined : spotNodes.get(spot)
    if (node !== undefined) {
      const own = ownBox(node, parts.get(spot ?? '') ?? [])
      const room = own.getSize(new Vector3())
      scale *= Math.min(room.x / (extent.x * scale || 1), room.y / (extent.y * scale || 1), room.z / (extent.z * scale || 1))
      holder.position.copy(new Vector3((own.min.x + own.max.x) / 2, own.min.y, (own.min.z + own.max.z) / 2).applyMatrix4(node.matrixWorld))
      holder.rotation.y = new Euler().setFromQuaternion(node.getWorldQuaternion(new Quaternion()), 'YXZ').y
      place = { fit: spot ?? '' }
      stoodIn = parts.get(spot ?? '') ?? []
      for (const mesh of stoodIn) mesh.visible = false
    } else {
      holder.position.copy(floorPoint())
      place = { at: [holder.position.x, -holder.position.z, holder.position.y], turn: 0 }
    }
    holder.scale.setScalar(scale)
    scene.add(holder)
    holder.updateMatrixWorld(true)
    trial = holder
    holder.traverse((child) => { if (child instanceof Mesh) trialMeshes.push(child as Mesh) })
    chosen = new Set(trialMeshes)
    ;(outline.uniforms.ink as { value: Vector3 }).value = screenColour(
      getComputedStyle(host).getPropertyValue('--dsw-alias-brand-primary').trim() || getComputedStyle(host).color,
    )
    render()
    return place
  }

  // ── Comparing a sketch with its finish ─────────────────────────────────
  const clearCompare = (): void => {
    if (other === undefined) return
    scene.remove(other)
    other.traverse((node) => {
      if (!(node instanceof Mesh)) return
      node.geometry.dispose()
      for (const material of [node.material].flat() as Material[]) {
        for (const value of Object.values(material) as unknown[]) if (value instanceof Texture) value.dispose()
        material.dispose()
      }
    })
    other = undefined
    render()
  }
  /**
   * Show a finish beside the model on the stage, which is its sketch. The
   * finish was saved at the sketch's size and place, so it stands where the
   * sketch stands; the line between them starts in the middle of the view.
   * @param bytes - the finish's GLB.
   */
  const compare = async (bytes: ArrayBuffer): Promise<void> => {
    const { scene: loaded } = await new GLTFLoader(manager).parseAsync(checked(bytes), '')
    clearCompare()
    loaded.visible = false
    scene.add(loaded)
    other = loaded
    const width = Math.max(1, host.clientWidth)
    split = (inset.left + (width - inset.left - inset.right) / 2) / width
    render()
  }

  let frame = 0
  const pause = (): void => { cancelAnimationFrame(frame) }
  const seek = (seconds: number): void => {
    mixer.setTime(Math.min(seconds, Math.max(0, duration - 0.00001)))
    render()
  }
  return {
    duration,
    hash,
    pause,
    seek,
    pose,
    reframe,
    play(from: number, tick: (seconds: number) => void): void {
      pause()
      const start = performance.now() - from * 1000
      const step = (now: number): void => {
        const seconds = ((now - start) / 1000) % duration
        seek(seconds)
        tick(seconds)
        frame = requestAnimationFrame(step)
      }
      frame = requestAnimationFrame(step)
    },
    reset(): void {
      focus('')
      stand(opening)
    },
    /**
     * Time drawing the place as it stands. Each frame waits for the graphics card to finish, by reading one
     * pixel back, so the time is the drawing's own and not the screen's refresh. The first frame is left out
     * because it builds the shaders.
     */
    measure(frames = 20): { frameMs: number; drawCalls: number; triangles: number; width: number; height: number } {
      const gl = renderer.getContext()
      const pixel = new Uint8Array(4)
      const draw = (): void => {
        renderer.clear()
        renderer.render(scene, camera)
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
      }
      draw()
      const start = performance.now()
      for (let index = 0; index < frames; index += 1) draw()
      const frameMs = (performance.now() - start) / frames
      const { calls, triangles } = renderer.info.render
      const size = renderer.getDrawingBufferSize(new Vector2())
      render()
      return { frameMs: Math.round(frameMs * 100) / 100, drawCalls: calls, triangles, width: size.x, height: size.y }
    },
    focus,
    spots,
    /** The models kept in the scene, each with where it came from. */
    models,
    /** The library surfaces on parts. */
    surfaces,
    /** The library light setting Blender lights the place with, if any; setLight shows it here. */
    light: lit,
    /**
     * Light the place with a light setting's picture (Radiance HDR bytes), as Blender does, or with none go
     * back to the studio light. Blender's sky and three's meet glTF's axes the same way round, so it needs no turn.
     */
    async setLight(bytes: ArrayBuffer | undefined): Promise<void> {
      if (bytes === undefined) {
        scene.environment = surroundings.texture
        sun.visible = false
        light.visible = ambient.visible = true
        sky?.dispose()
        sky = undefined
        render()
        return
      }
      const address = URL.createObjectURL(new Blob([bytes]))
      try {
        const picture = await new HDRLoader().setDataType(FloatType).loadAsync(address) as DataTexture
        const found = takeSun(picture.image as { width: number; height: number; data: Float32Array })
        picture.needsUpdate = true
        picture.mapping = EquirectangularReflectionMapping
        const generator = new PMREMGenerator(renderer)
        const next = generator.fromEquirectangular(picture)
        generator.dispose()
        picture.dispose()
        sky?.dispose()
        sky = next
        scene.environment = next.texture
        light.visible = ambient.visible = false
        sun.visible = found !== undefined
        if (found !== undefined) {
          sun.color.copy(found.colour)
          sun.intensity = found.strength
          sun.position.copy(centre).addScaledVector(found.direction, radius * 2)
          const reachOf = sun.shadow.camera
          reachOf.left = reachOf.bottom = -radius * 1.1
          reachOf.right = reachOf.top = radius * 1.1
          reachOf.near = radius * 0.1
          reachOf.far = radius * 4
          reachOf.updateProjectionMatrix()
        }
        render()
      } finally {
        URL.revokeObjectURL(address)
      }
    },
    tryModel,
    clearTrial,
    compare,
    clearCompare,
    /** Where the compare line stands, as a share of the stage's width. */
    split: (): number => split,
    /** Move the compare line. */
    setSplit(share: number): void {
      split = Math.min(1, Math.max(0, share))
      render()
    },
    /** Whether the place has a roof or walls for Inside to take away. */
    canOpen: roofs.length + walls.length > 0,
    /** Look inside, with the roof and the near walls hidden here only; Blender keeps them. */
    inside(on: boolean): void {
      opened = on
      render()
    },
    /**
     * Where the camera stands and looks, in Blender's axes (Z up), with its vertical angle, so a
     * still can be taken from the angle on screen. The model arrives from Blender as glTF, Y up.
     */
    view: (): { at: number[]; target: number[]; fov: number } => {
      const blender = (point: Vector3): number[] => [point.x, -point.z, point.y]
      return { at: blender(camera.position), target: blender(orbit.target), fov: FOV }
    },
    camera: (): number[] => camera.position.toArray(),
    /** Stand where a note was left. */
    look(position: readonly number[]): void {
      camera.position.fromArray([...position])
      orbit.update()
      render()
    },
    /** Outline one part, or several; an empty name or list clears it. */
    choose(part: string | readonly string[]): void {
      const names = new Set(typeof part === 'string' ? [part] : part)
      chosen = new Set(shown.filter(mesh => names.has(labelOf(partOf(mesh)))))
      ;(outline.uniforms.ink as { value: Vector3 }).value = screenColour(
        getComputedStyle(host).getPropertyValue('--dsw-alias-brand-primary').trim() || getComputedStyle(host).color,
      )
      render()
    },
    /** Where a spot on a part is now, or undefined when the part is gone. */
    place(part: string, at: PartSpot): StagePoint | undefined {
      if (part === TRIAL) {
        if (trial === undefined) return undefined
        const box = new Box3().setFromObject(trial)
        const top = new Vector3((box.min.x + box.max.x) / 2, box.max.y, (box.min.z + box.max.z) / 2).project(camera)
        return { x: (top.x + 1) / 2, y: (1 - top.y) / 2, behind: false }
      }
      const mesh = shown.find(one => labelOf(partOf(one)) === part)
      if (mesh === undefined) return undefined
      const node = partOf(mesh)
      const spot = new Vector3(...at.point).applyMatrix4(node.matrixWorld)
      const facing = new Vector3(...at.normal).transformDirection(node.matrixWorld)
      const behind = facing.dot(camera.position.clone().sub(spot)) < 0
      const seen = spot.project(camera)
      return { x: (seen.x + 1) / 2, y: (1 - seen.y) / 2, behind }
    },
    dispose(): void {
      clearTrial()
      clearCompare()
      pause()
      mixer.stopAllAction()
      mixer.uncacheRoot(model)
      observer.disconnect()
      orbit.dispose()
      for (const mesh of [...meshes, pool, ground]) {
        mesh.geometry.dispose()
        for (const material of [mesh.material].flat()) {
          for (const value of Object.values(material) as unknown[]) {
            if (value instanceof Texture) value.dispose()
          }
          material.dispose()
        }
      }
      for (const one of [mask, dark, bright, outline, surroundings]) one.dispose()
      sky?.dispose()
      sun.shadow.dispose()
      renderer.dispose()
      canvas.remove()
    },
  }
}

/** A mounted stage. */
export type ModelStage = Awaited<ReturnType<typeof mountModel>>
