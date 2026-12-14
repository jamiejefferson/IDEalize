/**
 * The 3D view's stage: one self-contained GLB, framed on the model itself,
 * turned by dragging, with the part under a click reported to the view.
 * @module @idealize/ui-gallery/client/model-stage
 */

import {
  AmbientLight, AnimationMixer, Box3, CanvasTexture, DirectionalLight, LoadingManager, Mesh, MeshBasicMaterial,
  NoBlending, NormalBlending, OrthographicCamera, PerspectiveCamera, PlaneGeometry, PMREMGenerator, Raycaster, Scene,
  ShaderMaterial, Texture, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget, ACESFilmicToneMapping,
} from 'three'
import type { Material, Object3D } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { around, fitDistance, setPieces } from './model-frame.ts'
import type { PartBox, StageInset } from './model-frame.ts'
import type { PartSpot } from './model-notes.ts'

const FOV = 30
/** The angle a model first shows from: a little above, off one corner. */
const OPENING = new Vector3(-1, 0.5, 1.5).normalize()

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
 * meshes under one named object, and Blender knows only that object.
 */
function partOf(mesh: Object3D): Object3D {
  for (let node: Object3D | null = mesh; node !== null; node = node.parent) if (node.userData.name !== undefined) return node
  return mesh
}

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
  const size = high.clone().sub(low)
  const radius = size.length() / 2
  if (!Number.isFinite(radius) || radius <= 0) throw Error('Empty model')

  // ── Light, ground and camera ───────────────────────────────────────────
  const renderer = new WebGLRenderer({ antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
  renderer.toneMapping = ACESFilmicToneMapping
  renderer.autoClear = false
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
  scene.add(model, light, new AmbientLight(0xffffff, 0.2))

  const pool = new Mesh(
    new PlaneGeometry(size.x * 1.35 || radius, size.z * 1.35 || radius),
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

  const drawOutline = (): void => {
    const own = new Map<Mesh, Material | Material[]>()
    for (const mesh of shown) {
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
  const render = (): void => {
    renderer.clear()
    renderer.render(scene, camera)
    if (chosen.size > 0) drawOutline()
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
  let down: PointerEvent | undefined
  canvas.onpointerdown = (event) => { down = event }
  canvas.onpointerup = (event) => {
    if (down === undefined || Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) > 4) return
    const area = canvas.getBoundingClientRect()
    ray.setFromCamera(new Vector2(
      (2 * (event.clientX - area.left)) / area.width - 1, 1 - (2 * (event.clientY - area.top)) / area.height,
    ), camera)
    const hit = ray.intersectObjects(shown, false)[0]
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
    reset(): void { stand(opening) },
    camera: (): number[] => camera.position.toArray(),
    /** Stand where a note was left. */
    look(position: readonly number[]): void {
      camera.position.fromArray([...position])
      orbit.update()
      render()
    },
    /** Outline one part; an empty name clears it. */
    choose(part: string): void {
      chosen = new Set(part === '' ? [] : shown.filter(mesh => labelOf(partOf(mesh)) === part))
      ;(outline.uniforms.ink as { value: Vector3 }).value = screenColour(
        getComputedStyle(host).getPropertyValue('--dsw-alias-brand-primary').trim() || getComputedStyle(host).color,
      )
      render()
    },
    /** Where a spot on a part is now, or undefined when the part is gone. */
    place(part: string, at: PartSpot): StagePoint | undefined {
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
      renderer.dispose()
      canvas.remove()
    },
  }
}

/** A mounted stage. */
export type ModelStage = Awaited<ReturnType<typeof mountModel>>
