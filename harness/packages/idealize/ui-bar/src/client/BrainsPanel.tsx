/**
 * The Models drawer shows what runs each view.
 *
 * - Coding
 *   names the command-line app a fresh Terminal shell starts
 *   (`GET /idealize/terminal/launches`) and Change writes the Terminal's
 *   default launch command.
 * - Chat, 3D and Studio chat each have a chat model of their own, chosen in
 *   one shared model browser. 3D and Studio chat never follow Chat: until a
 *   person chooses, the host picks from the connected models and the row says
 *   so. The pane reads all three (`GET /idealize/models/state`) and writes
 *   choices with `POST /idealize/models/default`.
 * - Studio names the
 *   services its image, video and sound models run on and opens the key field
 *   of the one that is missing. Studio chat, the row under it, is the model
 *   that writes their brief.
 * - Add another model: a second command-line app, a key from a model company
 *   (the service list with its key fields, sign-ins, keys-file import and the
 *   upstream provider editor), the free route, and the key gateway.
 * - Studio models you have approved: `GET /idealize/generate/approved`, with
 *   Ask again withdrawing one approval. A host without the route serves an
 *   empty list.
 * - Recent model changes: the router's log, read when the disclosure opens.
 *
 * The file and the component keep the name the drawer imports. Every save
 * raises {@link notifyBrainsChanged}, which the welcome card and the gateway
 * row listen for. The token and cost tables live in the Time & cost pane
 * (WorkPanel.tsx, BudgetSection.tsx).
 */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import type { ModelsSettingsSectionHost, ModelsSectionInjected } from '@deepseek-ai/dsh-client-ui-settings-models/client'
import type { BrainsRequest } from './bar-store.ts'
import { notifyBrainsChanged } from './brains-changed.ts'
import { providerDisplayName } from './format.ts'
import type { BarKey } from './locales.ts'
import { chatModel, cleanName, mediaModel } from './model-browser.ts'
import type { BrowserModel, ChatModelDetail, MediaCandidateModel, MediaPrice, RatingMap } from './model-browser.ts'
import { ModelBrowser } from './ModelBrowser.tsx'
import type { BrowserExample } from './ModelBrowser.tsx'
import { RecentModelChanges } from './RouterTab.tsx'
import { SectionHead } from './SectionHead.tsx'
import { GatewayRow } from './GatewayRow.tsx'
import css from './BrainsPanel.module.css'

export { providerDisplayName } from './format.ts'

/** Mutating /idealize routes require the auth marker (host route fence). */
const HEADERS = { 'x-idealize-auth': '1', 'content-type': 'application/json' }

/** The upstream provider editor, delivered through the Context (index.ts). */
export interface BrainsPanelHost {
  models: { Component: ModelsSettingsSectionHost['Component']; props: ModelsSectionInjected }
  /**
   * Move the open chat onto a preset's model. The pane no longer edits
   * presets, so it never calls this; the member stays because the drawer's
   * host object supplies it.
   * @param brainId - the preset that was saved.
   * @returns once the write settled.
   */
  followBrain: (brainId: string) => Promise<void>
}

/** When the pane reads a newly connected service's models again. */
const CATALOGUE_REREADS_MS = [10_000, 60_000, 180_000]
/** What the host's connection check found. */
type ServiceCheck = 'working' | 'refused' | 'no-credit' | 'no-keys' | 'failed' | 'untested'

/** One provider route of the state payload. */
interface ProviderState {
  provider: string
  displayName: string
  auth: 'oauth' | 'apiKey' | 'free'
  connected: boolean
  models: string[]
}

/** The spaces whose chat model is set apart from Chat's. */
type OwnModelSpace = 'studio' | '3d'

/** The /idealize/models/state payload (host half of @idealize/models). */
interface ModelsState {
  /** What new Studio and 3D chats start on; `automatic` while the app picks it. */
  spaces?: Partial<Record<OwnModelSpace, { provider: string; model: string; automatic: boolean } | null>>
  default?: { provider: string; model: string } | null
  providers: ProviderState[]
}

/** One catalogue entry of GET /idealize/terminal/launches: a command-line app the Terminal can start. */
interface TerminalCliOption {
  id: string
  label: string
  command: string
  installed: boolean | null
}

/** The GET /idealize/terminal/launches payload (host half of @idealize/ui-terminal; no catalogue outside the desktop app). */
interface TerminalLaunchesState {
  default: string
  catalog?: TerminalCliOption[]
}

/** One route of GET /idealize/models/details: its chat models with what the browser shows of them. */
interface ChatDetailsProvider {
  provider: string
  displayName: string
  models: ChatModelDetail[]
}

/**
 * One row of GET /idealize/brains/services: a service the person can connect,
 * chat route or generation backend alike, described by what it makes.
 */
interface ServiceRow {
  id: string
  kind: 'chat' | 'media'
  name: string
  makes: ('chat' | 'image' | 'video' | 'audio')[]
  connected: boolean
  keyUrl?: string
  signIn?: boolean
}

/** One row of GET /idealize/brains/media, as far as the Studio row reads it. */
interface MediaPresetRow {
  id: string
  /** The default for this kind; null while the app picks for each request. */
  model?: { backend: string; model: string } | null
  candidates: { backend: string; model: MediaCandidateModel }[]
}

/** The three kinds Studio makes, each with a default of its own, in the order the pane lists them. */
const MEDIA_SLOTS = ['images', 'motion', 'sound'] as const
type MediaSlot = typeof MEDIA_SLOTS[number]
const SLOT_MAKES = { images: 'image', motion: 'video', sound: 'audio' } as const satisfies Record<MediaSlot, string>
const isMediaSlot = (value: unknown): value is MediaSlot => (MEDIA_SLOTS as readonly unknown[]).includes(value)

/** The model 3D sketches run on until the person chooses one (JJ, 14 Dec 2026). */
const SKETCH_DEFAULT = { backend: 'fal', model: 'tripo3d/h3.1/text-to-3d' }
/** The sketch models offered first, cheapest shape first; the rest wait behind Other models (board 08). */
const SKETCH_SHORTLIST = ['tripo3d/p1/text-to-3d', 'tripo3d/h3.1/text-to-3d', 'tripo3d/p2/text-to-3d']
/** The model finishes run on until the person chooses one (JJ, 14 Dec 2026). */
const FINISH_DEFAULT = { backend: 'fal', model: 'meshy/v7/retexture' }
/** The painting models offered first; the rest wait behind Other models (board 08). */
const FINISH_SHORTLIST = ['meshy/v7/retexture', 'meshy/v6/retexture', 'fal-ai/trellis-2/retexture']

/** The 3D view's two paid steps: a plain shape from words, and its finish. */
const SHAPE_ROWS = {
  sketch: {
    fallback: SKETCH_DEFAULT, fallbackName: 'Tripo H3.1', shortlist: SKETCH_SHORTLIST,
    // A sketch starts from words; models that need a picture or a model first are left out.
    fits: (needs: readonly string[]) => needs.length === 0,
    keys: {
      main: 'models.sketch.main', note: 'models.sketch.note', each: 'models.sketch.each', choose: 'models.sketch.choose',
      other: 'models.sketch.other', none: 'models.sketch.none', saved: 'models.sketch.saved',
    },
  },
  finish: {
    fallback: FINISH_DEFAULT, fallbackName: 'Meshy 7', shortlist: FINISH_SHORTLIST,
    fits: (needs: readonly string[]) => needs.includes('model'),
    keys: {
      main: 'models.finish.main', note: 'models.finish.note', each: 'models.finish.each', choose: 'models.finish.choose',
      other: 'models.sketch.other', none: 'models.sketch.none', saved: 'models.finish.saved',
    },
  },
} as const

/** One shape's price as fal lists it: `$0.10`, or the unit price with its unit. */
function shapePrice(price: MediaPrice | undefined): string | undefined {
  if (price === undefined) return undefined
  const amount = price.perOutput?.amount ?? price.unitPrice
  const figure = price.currency === 'USD' ? `$${amount.toFixed(2)}` : `${amount.toFixed(2)} ${price.currency}`
  return price.perOutput === undefined && !['request', 'requests', 'generation', 'generations', 'model', 'models', 'call', 'calls'].includes(price.unit) ? `${figure} per ${price.unit}` : figure
}

/** A media model as the browser names its rows; empty while the app picks. */
const refValue = (choice: { backend: string; model: string } | null): string => choice === null ? '' : `${choice.backend} ${choice.model}`

/** One example output a media model's service publishes, for the browser's detail pane. */
async function fetchExample(backend: string, model: string): Promise<BrowserExample | null> {
  const answer = await getJson<{ example: BrowserExample | null }>(`/idealize/brains/media/example?${new URLSearchParams({ backend, model }).toString()}`)
  return answer?.example ?? null
}

/** The services Studio's media models run on, in the order the pane offers their keys. */
const STUDIO_SERVICES = ['openrouter', 'fal', 'google'] as const

/** One model of GET /idealize/generate/approved: a paid Studio model that runs without asking. */
interface ApprovedModel {
  key: string
  backend: string
  model: string
  name: string
}

/** Where an open key field renders: under the Studio row, or in the service list. */
type KeyPlace = 'studio' | 'list'

/** The open key field: its service, where it renders, and the key typed so far. */
interface ServiceDraft {
  id: string
  kind: 'chat' | 'media'
  place: KeyPlace
  value: string
}

/**
 * The command-line apps the Coding row offers, in the order it lists them.
 * `ids` are catalogue ids of the launches route; a choice with two ids is one
 * row that uses whichever of its apps the computer has.
 */
const CODING_APPS: readonly { key: string; ids: readonly string[]; label: BarKey }[] = [
  { key: 'claude-code', ids: ['claude-code'], label: 'models.app.claudeCode' },
  { key: 'codex', ids: ['codex'], label: 'models.app.codex' },
  { key: 'antigravity', ids: ['antigravity', 'gemini'], label: 'models.app.antigravity' },
  { key: 'kimi', ids: ['kimi'], label: 'models.app.kimi' },
]

/** The plans offered as a next step, by route. */
const PLAN_NAMES: Readonly<Record<string, BarKey>> = {
  anthropic: 'brains.accounts.planClaude',
  'openai-codex': 'brains.accounts.planChatGpt',
}

/** The keyed services offered as a next step, with why each is worth having. */
const NEXT_SERVICES: Readonly<Record<string, BarKey>> = {
  openrouter: 'brains.accounts.openrouter',
  fal: 'brains.accounts.fal',
}

/** The id prefix of a route or backend served through the organisation's key gateway (`@idealize/services`). */
const GATEWAY_PREFIX = 'gateway-'

/** How a route's id reads where no catalogue names it, by the words a plain capital gets wrong. */
const ID_WORDS: Readonly<Record<string, string>> = { deepseek: 'DeepSeek', gpt: 'GPT', glm: 'GLM', openai: 'OpenAI', ai: 'AI' }

/**
 * A model's readable name from its route id, for when no catalogue has been read
 * yet: `deepseek/deepseek-v4-flash` reads DeepSeek V4 Flash.
 * @param id - the model id.
 * @returns the name to show.
 */
export function readableModelId(id: string): string {
  const last = id.slice(id.lastIndexOf('/') + 1).replace(/^~/, '').replace(/-latest$/, '').replace(/:[a-z]+$/, '')
  return last.split('-').filter(word => word !== '').map((word) => {
    const known = ID_WORDS[word.toLowerCase()]
    if (known !== undefined) return known
    return /^v?\d/.test(word) ? word.toUpperCase() : `${word.charAt(0).toUpperCase()}${word.slice(1)}`
  }).join(' ')
}

/** A catalogue name without the maker it opens with: `Google: Lyria 3` reads Lyria 3. */
const withoutMaker = (name: string): string => /^[^:]{2,40}:\s+(.+)$/.exec(name)?.[1] ?? name

/** Alphabetical, case-blind, with digit runs compared by value so `gpt-5.10` follows `gpt-5.9`. */
const byName = (left: string, right: string): number => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })

/**
 * The chat catalogue as the browser lists it: providers by display name,
 * each provider's models by id, both alphabetical. The routes serve their
 * lists in registration and catalogue order, which reads as random.
 */
function sortedProviders<T extends { displayName: string; models: string[] }>(providers: readonly T[]): T[] {
  return [...providers]
    .sort((left, right) => byName(left.displayName, right.displayName))
    .map(provider => ({ ...provider, models: [...provider.models].sort(byName) }))
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const response = await fetch(url)
    return response.ok ? await response.json() as T : null
  } catch {
    return null
  }
}

/** POST and keep the host's reason for a refusal, so the row can show it. */
async function postForReason(url: string, body: unknown): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })
    const parsed = response.headers.get('content-type')?.includes('json') === true
      ? await response.json() as { error?: unknown }
      : undefined
    const reason = typeof parsed?.error === 'string' ? parsed.error : undefined
    return { ok: response.ok, ...reason === undefined ? {} : { error: reason } }
  } catch {
    return { ok: false }
  }
}

/** POST a document as it was read, and keep what the host connected or why it refused. */
async function postDocument(url: string, text: string): Promise<{ ok: boolean; error?: string; connected: string[] }> {
  try {
    const response = await fetch(url, { method: 'POST', headers: HEADERS, body: text })
    const parsed = response.headers.get('content-type')?.includes('json') === true
      ? await response.json() as { error?: unknown; connected?: unknown }
      : undefined
    const reason = typeof parsed?.error === 'string' ? parsed.error : undefined
    const connected = Array.isArray(parsed?.connected)
      ? (parsed.connected as { name?: unknown }[]).map(row => typeof row.name === 'string' ? row.name : '').filter(name => name !== '')
      : []
    return { ok: response.ok, connected, ...reason === undefined ? {} : { error: reason } }
  } catch {
    return { ok: false, connected: [] }
  }
}

async function post(url: string, body: unknown): Promise<boolean> {
  try {
    return (await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })).ok
  } catch {
    return false
  }
}

/**
 * Render the Models pane.
 * @param props.host - the provider editor face (index.ts).
 * @param props.request - what another surface asked this pane to open.
 * @param props.onRequestHandled - marks the request handled.
 * @param props.t - bar copy.
 * @returns the pane element tree.
 */
export function BrainsPanel({ host, request, onRequestHandled, t }: {
  host: BrainsPanelHost
  /** What another surface asked this pane to do; null when nothing is outstanding. */
  request?: BrainsRequest | null
  /** Mark {@link request} handled, so reopening the pane does not replay it. */
  onRequestHandled?: () => void
  t: (key: BarKey, params?: Record<string, string | number>) => string
}) {
  const [state, setState] = useState<ModelsState | null>(null)
  const [launches, setLaunches] = useState<TerminalLaunchesState | null>(null)
  const [media, setMedia] = useState<MediaPresetRow[] | null>(null)
  const [services, setServices] = useState<ServiceRow[] | null>(null)
  const [approved, setApproved] = useState<ApprovedModel[]>([])
  const [serviceDraft, setServiceDraft] = useState<ServiceDraft | null>(null)
  // Why the open key form's last Connect failed. Shown inside the form: the
  // pane's status line sits below every section, out of sight of a form open
  // halfway down the list, so a refused key looked like a dead button (JJ,
  // 30 Oct 2026: "nothing happens when i click").
  const [serviceError, setServiceError] = useState<{ id: string; kind: 'chat' | 'media'; message: string } | null>(null)
  /** What each service's last connection check found, by `kind:id`. */
  const [checks, setChecks] = useState<Record<string, ServiceCheck | 'checking'>>({})
  /** The Coding row's list of apps. */
  const [codingOpen, setCodingOpen] = useState(false)
  const [shapeOpen, setShapeOpen] = useState<{ sketch: false | 'short' | 'all'; finish: false | 'short' | 'all' }>({ sketch: false, finish: false })
  /** The list under "Another subscription". */
  const [subscriptionsOpen, setSubscriptionsOpen] = useState(false)
  /** The service list under "A key from a model company". */
  const [keysOpen, setKeysOpen] = useState(false)
  /** The full, searchable list of services not yet connected. */
  const [adding, setAdding] = useState(false)
  const [serviceQuery, setServiceQuery] = useState('')
  /** The route an "Add key" asked for, until the services list can place it. */
  const [keyFor, setKeyFor] = useState<string | null>(null)
  const [providerEditor, setProviderEditor] = useState(false)
  /** The view whose default the model browser is editing. */
  const [browsing, setBrowsing] = useState<'chat' | OwnModelSpace | MediaSlot | false>(false)
  // The person's ratings, read each time the browser opens so a rating given from a chat shows on the card.
  const [ratings, setRatings] = useState<RatingMap | undefined>(undefined)
  useEffect(() => {
    if (!browsing) return
    let live = true
    void getJson<{ models: RatingMap }>('/idealize/router/ratings').then((answer) => {
      if (live && answer !== null) setRatings(answer.models)
    })
    return () => { live = false }
  }, [browsing])
  const rate = async (model: BrowserModel, tag: string, stars: number | null): Promise<void> => {
    try {
      const response = await fetch('/idealize/router/ratings', {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ kind: model.makes, provider: model.provider, model: model.id, tag, stars, label: model.name }),
      })
      if (response.ok) setRatings((await response.json() as { models: RatingMap }).models)
    } catch {
      // The card keeps what it showed; the next open reads the file again.
    }
  }
  /** Every chat model's description, abilities and price. */
  const [chatDetails, setChatDetails] = useState<ChatDetailsProvider[] | null>(null)
  const [status, setStatus] = useState('')

  /** Set while the key page is open from Turn on, so the turn-on can finish when the person returns. */
  const freeWaiting = useRef(false)
  const refreshState = useCallback(async () => {
    const [next, details] = await Promise.all([
      getJson<ModelsState>('/idealize/models/state'),
      getJson<{ providers: ChatDetailsProvider[] }>('/idealize/models/details'),
    ])
    setState(next)
    setChatDetails(details?.providers ?? [])
  }, [])
  const refreshLaunches = useCallback(async () => {
    const commands = await getJson<TerminalLaunchesState>('/idealize/terminal/launches')
    setLaunches(commands?.catalog === undefined ? null : commands)
  }, [])
  const refreshMedia = useCallback(async () => {
    const [presets, list] = await Promise.all([
      getJson<{ presets: MediaPresetRow[] }>('/idealize/brains/media'),
      getJson<{ services: ServiceRow[] }>('/idealize/brains/services'),
    ])
    setMedia(presets?.presets ?? null)
    setServices(list?.services ?? null)
  }, [])
  // A host without the approvals route answers 404, which reads as no approvals.
  const refreshApproved = useCallback(async () => {
    const list = await getJson<{ models?: ApprovedModel[] }>('/idealize/generate/approved')
    setApproved(Array.isArray(list?.models) ? list.models : [])
  }, [])

  useEffect(() => {
    void refreshState()
    void refreshLaunches()
    void refreshMedia()
    void refreshApproved()
  }, [refreshState, refreshLaunches, refreshMedia, refreshApproved])
  // Another surface hands this pane the provider key it is waiting on. Acting
  // on the request once and clearing it keeps a later reopen of the pane from
  // replaying it. The requests that opened a preset's sheet have nothing left
  // to open, so they are cleared unanswered.
  useEffect(() => {
    if (request === undefined || request === null) return
    if (request.kind === 'add-key') {
      if (request.provider !== undefined) setKeyFor(request.provider)
      else setProviderEditor(true)
    }
    onRequestHandled?.()
  }, [request, onRequestHandled])

  // "Add key" names a route, so it opens that route's own key field. The editor
  // sheet lists only routes already configured: OpenRouter was never on it, so
  // the button led nowhere (JJ, 4 Nov 2026). A route the list cannot place,
  // such as a custom provider, still goes to the sheet.
  useEffect(() => {
    if (keyFor === null || services === null) return
    setKeyFor(null)
    const row = services.find(entry => entry.id === keyFor && entry.signIn !== true)
    if (row === undefined) {
      setProviderEditor(true)
      return
    }
    setKeysOpen(true)
    setAdding(!row.connected)
    setServiceError(null)
    setServiceDraft({ id: row.id, kind: row.kind, place: 'list', value: '' })
  }, [keyFor, services])

  /** A route's name anywhere in the pane: one rule ({@link providerDisplayName}) over the state payload's entry. */
  const providerName = (provider: string): string =>
    providerDisplayName(provider, state?.providers.find(p => p.provider === provider)?.displayName)
  /** A chat model by its readable name, without the maker the catalogue repeats. */
  const modelName = (model: { provider: string; model: string }): string => {
    const name = chatDetails?.find(row => row.provider === model.provider)?.models.find(row => row.id === model.model)?.name
    return name === undefined ? readableModelId(model.model) : withoutMaker(name)
  }

  // ── Coding ─────────────────────────────────────────────────────────────
  /**
   * The catalogue entry one offered app resolves to: the entry already in use
   * when it is one of the app's, else the first the computer has, else the first listed.
   */
  const entryFor = (ids: readonly string[]): TerminalCliOption | undefined => {
    const entries = (launches?.catalog ?? []).filter(entry => ids.includes(entry.id))
    return entries.find(entry => entry.command === launches?.default)
      ?? entries.find(entry => entry.installed === true)
      ?? entries[0]
  }
  const offeredIds = CODING_APPS.flatMap(app => app.ids)
  /** Every app the pane lists: the four it names, then any other the catalogue carries. A plain shell is no app. */
  const codingChoices = [
    ...CODING_APPS.flatMap((app) => {
      const entry = entryFor(app.ids)
      return entry === undefined ? [] : [{ key: app.key, label: t(app.label), entry }]
    }),
    ...(launches?.catalog ?? [])
      .filter(entry => !offeredIds.includes(entry.id) && entry.command !== '')
      .map(entry => ({ key: entry.id, label: entry.label, entry })),
  ]
  const currentChoice = codingChoices.find(choice => choice.entry.command === launches?.default)
  /** Persist which command-line app a fresh Terminal shell starts. The command travels whole, so the host needs no catalogue. */
  const saveLaunch = async (command: string, label: string): Promise<void> => {
    const ok = await post('/idealize/terminal/launch', { command })
    setStatus(ok ? t('models.coding.saved', { app: label }) : t('models.coding.failed'))
    if (!ok) return
    setCodingOpen(false)
    notifyBrainsChanged()
    await refreshLaunches()
  }

  // ── Services and keys ──────────────────────────────────────────────────
  const checkService = async (row: Pick<ServiceRow, 'id' | 'kind'>): Promise<void> => {
    const key = `${row.kind}:${row.id}`
    setChecks(now => ({ ...now, [key]: 'checking' }))
    try {
      const response = await fetch('/idealize/brains/services/check', { method: 'POST', headers: HEADERS, body: JSON.stringify({ id: row.id, kind: row.kind }) })
      const body = await response.json() as { check?: ServiceCheck }
      setChecks(now => ({ ...now, [key]: body.check ?? 'failed' }))
    } catch {
      setChecks(now => ({ ...now, [key]: 'failed' }))
    }
  }
  /**
   * Connect a service with the key the person pasted. One call for both kinds:
   * the route knows where a chat route's key belongs and where a generation
   * backend's does, so this surface never has to.
   */
  const connectService = async (row: ServiceRow, value: string): Promise<void> => {
    setStatus('')
    setServiceError(null)
    const outcome = await postForReason('/idealize/brains/services', { id: row.id, kind: row.kind, apiKey: value })
    if (!outcome.ok) {
      // The route knows why it refused — an environment variable already
      // supplying this key, say. Its reason beats a generic "check the key".
      setServiceError({ id: row.id, kind: row.kind, message: outcome.error ?? t('brains.services.failed') })
      return
    }
    setStatus(t('brains.services.saved'))
    setServiceDraft(null)
    setAdding(false)
    void checkService(row)
    notifyBrainsChanged()
    // The models a newly connected service offers must be selectable at once:
    // a person who pastes a key and sees nothing change reads it as failure.
    await Promise.all([refreshMedia(), refreshState()])
    // A large catalogue is still arriving after the reply, so its models are picked up as they land.
    for (const delay of CATALOGUE_REREADS_MS) setTimeout(() => { void refreshMedia() }, delay)
  }

  // Every connected service is tried once when the list arrives, so a key that stopped working shows here first.
  const checkedOnce = useRef(new Set<string>())
  useEffect(() => {
    for (const row of services ?? []) {
      const key = `${row.kind}:${row.id}`
      if (!row.connected || row.signIn === true || checkedOnce.current.has(key)) continue
      checkedOnce.current.add(key)
      void checkService(row)
    }
    // The free route asks too: its engine can hold no keys while the route still lists models.
    if (!checkedOnce.current.has('chat:freetokens') && state?.providers.some(provider => provider.provider === 'freetokens' && provider.connected) === true) {
      checkedOnce.current.add('chat:freetokens')
      void checkService({ id: 'freetokens', kind: 'chat' })
    }
  }, [services, state])

  /** The hidden file field the "Import a keys file" link opens. */
  const keysFileField = useRef<HTMLInputElement>(null)

  /**
   * Connect every service a keys file names in one go. The file is sent as it
   * was read: the host owns what a keys file may say and answers with the
   * services it connected, or the one line it refused on.
   */
  const importKeysFile = async (file: File): Promise<void> => {
    setStatus('')
    const outcome = await postDocument('/idealize/brains/services/import', await file.text())
    if (!outcome.ok) {
      setStatus(outcome.error ?? t('brains.services.failed'))
      return
    }
    setStatus(t('brains.services.imported', { services: outcome.connected.join(', ') }))
    setServiceDraft(null)
    setAdding(false)
    notifyBrainsChanged()
    await Promise.all([refreshMedia(), refreshState()])
  }

  const generates = (row: ServiceRow): boolean => row.kind === 'media' || row.makes.some(kind => kind !== 'chat')
  // The free route keeps its own row: its key only opens the local engine, so "change key" means nothing there.
  const connectedServices = (services ?? []).filter(row => row.connected && row.id !== 'freetokens')
  /** Whether the service itself said this account cannot run: a refused key or no credit, never a check that got no answer. */
  const confirmedDown = (kind: ServiceRow['kind'], id: string): boolean => {
    const check = checks[`${kind}:${id}`]
    return check === 'refused' || check === 'no-credit'
  }
  // The next steps name services by id, so a route with two rows offers one.
  const nextServices = Object.keys(NEXT_SERVICES).flatMap((id) => {
    if ((services ?? []).some(row => row.id === id && row.connected)) return []
    const row = (services ?? []).find(entry => entry.id === id && entry.signIn !== true)
    return row === undefined ? [] : [row]
  })
  const matchesQuery = (name: string): boolean => name.toLowerCase().includes(serviceQuery.trim().toLowerCase())
  // Media first, so the services that make images, video and sound lead.
  const visibleServices = (services ?? [])
    .filter(row => !row.connected && !nextServices.includes(row) && matchesQuery(row.name))
    .sort((left, right) => generates(left) === generates(right) ? 0 : generates(left) ? -1 : 1)

  /** What a service makes, in the person's words; a service with an empty catalogue says so. */
  const makesLabel = (row: ServiceRow): string =>
    row.makes.length === 0
      ? t('brains.services.makesNothing')
      : row.makes.map(kind => t(`brains.services.makes.${kind}`)).join(' · ')

  // Signed-in subscriptions, or ones whose route is configured.
  const subscriptions = state?.providers.filter(p => p.auth === 'oauth' && (p.connected || p.models.length > 0)) ?? []
  const connectedPlans = subscriptions.filter(provider => provider.connected)
  const nextPlans = subscriptions.filter(provider => !provider.connected && PLAN_NAMES[provider.provider] !== undefined)
  // A plan nobody here is likely to reach for stays one search away, not gone.
  const otherPlans = subscriptions.filter(provider => !provider.connected && PLAN_NAMES[provider.provider] === undefined)
  const free = state?.providers.find(p => p.auth === 'free')

  // ── Chat ───────────────────────────────────────────────────────────────
  const chatDefault = state?.default ?? null
  /** The space being browsed for, when it keeps a model of its own. */
  const browsingSpace = browsing === 'chat' || browsing === false || isMediaSlot(browsing) ? undefined : browsing
  const browsingSlot = isMediaSlot(browsing) ? browsing : undefined
  const spaceChoice = browsingSpace === undefined ? undefined : state?.spaces?.[browsingSpace]
  // An automatic pick is not marked as chosen, and offers no way back to automatic.
  const browserChoice = browsingSpace === undefined ? chatDefault : spaceChoice?.automatic === false ? spaceChoice : null

  // Sorted by the name as shown, which is the resolved one, not the raw payload field.
  // Only routes that can answer are offered, as in the composer's list; before anything is connected the whole
  // catalogue shows, so it can still be browsed.
  const listedRoutes = state?.providers.filter(p => p.models.length > 0) ?? []
  const answeringRoutes = listedRoutes.filter(p => p.connected || p.auth === 'free')
  const modelOptions = sortedProviders(
    (answeringRoutes.length > 0 ? answeringRoutes : listedRoutes)
      .map(p => ({ ...p, displayName: providerDisplayName(p.provider, p.displayName) })),
  )
  /** The chat catalogue as the browser lists it: every route's models, described where the details route knows them. */
  const chatBrowserModels = (): BrowserModel[] => modelOptions.flatMap((provider) => {
    const described = chatDetails?.find(row => row.provider === provider.provider)?.models
    return provider.models.map(id => chatModel(
      provider.provider,
      provider.displayName,
      described?.find(row => row.id === id) ?? { id, name: id },
      t,
    ))
  })
  /** Save the model of Chat, 3D or Studio chat and refresh the launcher's settings. */
  const saveDefault = async (
    model: { provider: string; model: string; space?: OwnModelSpace } | { space: OwnModelSpace; model: null },
    saved: string,
  ): Promise<void> => {
    const ok = await post('/idealize/models/default', model)
    setStatus(ok ? saved : t('models.chat.failed'))
    if (!ok) return
    notifyBrainsChanged()
    await refreshState()
  }
  /** An empty 3D or Studio choice hands the pick back to the app. */
  const applyDefault = async (value: string): Promise<void> => {
    setBrowsing(false)
    if (browsingSlot !== undefined) {
      await saveMedia(browsingSlot, value)
      return
    }
    if (browsingSpace !== undefined && value === '') {
      await saveDefault({ space: browsingSpace, model: null }, t(`models.${browsingSpace}.automatic`))
      return
    }
    const split = value.indexOf(' ')
    if (split <= 0) return
    const model = { provider: value.slice(0, split), model: value.slice(split + 1) }
    if (browsingSpace !== undefined) {
      await saveDefault({ ...model, space: browsingSpace }, t(`models.${browsingSpace}.saved`, { model: modelName(model) }))
      return
    }
    await saveDefault(model, t('models.chat.saved', { model: modelName(model) }))
  }

  // ── Free models ────────────────────────────────────────────────────────
  const freeIsDefault = free !== undefined && chatDefault?.provider === free.provider
  const freeModel = free === undefined ? undefined : free.models.includes('auto') ? 'auto' : free.models[0]
  /**
   * Turn on makes the free route the default. A free engine with no key of its own first borrows the OpenRouter
   * key Brains keeps; only when there is none to lend does the key page open, and the turn-on then finishes when
   * the person comes back to this window with a key added there.
   */
  const turnOnFree = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (free === undefined || freeIsDefault) return
    event.preventDefault()
    const provider = free.provider
    void (async () => {
      let usable = free.connected
      if (!usable) {
        const response = await fetch('/idealize/freetokens/share-key', { method: 'POST', headers: HEADERS, body: '{}' }).catch(() => undefined)
        const answer = response?.ok === true ? await response.json().catch(() => ({})) as { usable?: unknown } : {}
        usable = answer.usable === true
      }
      if (usable && freeModel !== undefined) {
        await saveDefault({ provider, model: freeModel }, t('models.free.on'))
        return
      }
      freeWaiting.current = true
      window.open('/idealize/freetokens', '_blank', 'noopener')
    })()
  }
  // Back from the key page: read the routes again, and finish the turn-on once the free route can answer.
  useEffect(() => {
    const back = (): void => { if (freeWaiting.current) void refreshState() }
    window.addEventListener('focus', back)
    return () => { window.removeEventListener('focus', back) }
  }, [refreshState])
  useEffect(() => {
    if (!freeWaiting.current || free?.connected !== true || freeModel === undefined) return
    freeWaiting.current = false
    if (!freeIsDefault) void saveDefault({ provider: free.provider, model: freeModel }, t('models.free.on'))
  })

  // ── Studio ─────────────────────────────────────────────────────────────
  const serviceLabel = (backend: string): string =>
    (services ?? []).find(row => row.id === backend)?.name ?? providerDisplayName(backend)
  const viaGateway = (id: string): boolean =>
    (media ?? []).some(preset => preset.candidates.some(candidate => candidate.backend === `${GATEWAY_PREFIX}${id}`))
  /** Whether Studio can reach one service: by the person's own key, or through the organisation's gateway. */
  const studioHas = (id: string): boolean =>
    (services ?? []).some(row => row.id === id && row.connected && !confirmedDown(row.kind, row.id)) || viaGateway(id)
  // fal's catalogue is public, so the media route lists its models before a key is stored.
  const falModels = new Set((media ?? []).flatMap(preset => preset.candidates.filter(candidate => candidate.backend === 'fal').map(candidate => candidate.model.id))).size
  const studioGateway = STUDIO_SERVICES.some(viaGateway)
  const studioOn = STUDIO_SERVICES.filter(studioHas)
  /** The key rows Studio still offers, each opening its own field. An organisation's gateway pays for everything, so it offers none. */
  const studioMissing = studioGateway
    ? []
    : STUDIO_SERVICES.filter(id => !studioHas(id)).flatMap((id) => {
      // A generation backend's row where one exists: that is the row whose key Studio reads.
      const row = (services ?? []).filter(entry => entry.id === id && entry.signIn !== true)
        .sort((left, right) => Number(right.kind === 'media') - Number(left.kind === 'media'))[0]
      return row === undefined ? [] : [{ id, row }]
    })
  const studioAdd = (id: typeof STUDIO_SERVICES[number]): string => id === 'fal' && falModels > 0
    ? t('models.studio.addFalCount', { count: falModels })
    : t(`models.studio.add.${id}`)
  const studioBilled = studioGateway
    ? t('models.chat.gateway')
    : studioOn.length === 0 ? undefined : t('models.studio.billed', { services: studioOn.map(id => serviceLabel(id)).join(', ') })
  const presetOf = (slot: MediaSlot): MediaPresetRow | undefined => (media ?? []).find(preset => preset.id === slot)
  /** Whether a media model's service can run it now. */
  const runs = (backend: string): boolean => backend.startsWith(GATEWAY_PREFIX) || studioHas(backend)
  /** The models one kind can run on: the connected services' own, or the whole catalogue while nothing is connected. */
  const mediaModels = (slot: MediaSlot): BrowserModel[] => {
    const candidates = presetOf(slot)?.candidates ?? []
    const ready = candidates.filter(candidate => runs(candidate.backend))
    return (ready.length > 0 ? ready : candidates)
      .map(({ backend, model }) => mediaModel(backend, model, SLOT_MAKES[slot], serviceLabel(backend), t))
  }
  const slotChoice = (slot: MediaSlot): { backend: string; model: string } | null => presetOf(slot)?.model ?? null
  const slotName = (slot: MediaSlot, choice: { backend: string; model: string }): string => {
    const known = presetOf(slot)?.candidates.find(candidate => candidate.backend === choice.backend && candidate.model.id === choice.model)
    return known === undefined ? choice.model : cleanName(known.model.name)
  }
  /** Save the default for pictures, video or sound; an empty value leaves each request to the app. */
  const saveMedia = async (slot: MediaSlot, value: string): Promise<void> => {
    const split = value.indexOf(' ')
    const model = split <= 0 ? null : { backend: value.slice(0, split), model: value.slice(split + 1) }
    const ok = await post('/idealize/brains/media', { id: slot, model })
    setStatus(!ok
      ? t('models.chat.failed')
      : model === null ? t(`models.${slot}.automatic`) : t(`models.${slot}.saved`, { model: slotName(slot, model) }))
    if (!ok) return
    notifyBrainsChanged()
    await refreshMedia()
  }

  // ── Approved Studio models ─────────────────────────────────────────────
  const backendName = (backend: string): string => serviceLabel(backend)
  /** Withdraw one approval, so Studio asks again before that model's next use. */
  const askAgain = async (model: ApprovedModel): Promise<void> => {
    const ok = await post('/idealize/generate/approved', { key: model.key, approved: false })
    if (!ok) {
      setStatus(t('models.approved.failed'))
      return
    }
    setStatus('')
    setApproved(rows => rows.filter(row => row.key !== model.key))
    notifyBrainsChanged()
  }

  /**
   * A service's key field with its actions, the reason a Connect failed, and
   * the page a key comes from.
   * @param row - the service.
   * @param draft - the open draft, which is this service's.
   * @returns the form.
   */
  const keyForm = (row: ServiceRow, draft: ServiceDraft): ReactNode => (
    // A line of its own: the field is where a secret gets typed, and the key
    // page belongs directly under it, where someone without a key is already looking.
    <span className={css.keyPanel}>
      <span className={css.keyRow}>
        <input
          className={css.budgetInput}
          type="password"
          autoComplete="off"
          autoFocus
          aria-label={t('brains.services.field', { service: row.name })}
          placeholder={t('brains.services.placeholder')}
          value={draft.value}
          onChange={(event) => { setServiceDraft({ ...draft, value: event.target.value }) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void connectService(row, draft.value)
            if (event.key === 'Escape') setServiceDraft(null)
          }}
        />
        <span className={css.keyActions}>
          <button type="button" className={css.secondary} onClick={() => { setServiceDraft(null); setServiceError(null) }}>
            {t('brains.cancel')}
          </button>
          <button type="button" className={css.primary} onClick={() => { void connectService(row, draft.value) }}>
            {t('brains.services.connect')}
          </button>
        </span>
      </span>
      {serviceError?.id === row.id && serviceError.kind === row.kind && (
        <span className={css.keyError} role="alert" data-service-error={row.id}>{serviceError.message}</span>
      )}
      {row.keyUrl !== undefined && (
        <a className={css.rowHint} href={row.keyUrl} target="_blank" rel="noreferrer" data-service-key-link={row.id}>
          {t('brains.services.keyLink', { service: row.name })}
        </a>
      )}
    </span>
  )

  /** The open draft when it is this service's key field in this place. */
  const draftAt = (row: ServiceRow, place: KeyPlace): ServiceDraft | undefined =>
    serviceDraft?.id === row.id && serviceDraft.kind === row.kind && serviceDraft.place === place ? serviceDraft : undefined

  /**
   * One service: its name, what it makes, and a key field or the way to one.
   * Written once because a service can sit under Connected, Good next steps or
   * the full list.
   * @param row - the service.
   * @returns the row element.
   */
  const serviceRow = (row: ServiceRow): ReactNode => {
    const draft = draftAt(row, 'list')
    const check = checks[`${row.kind}:${row.id}`] ?? 'connected'
    return (
      <div
        className={css.providerRow}
        data-service={row.id}
        data-service-kind={row.kind}
        data-service-connected={row.connected ? '' : undefined}
      >
        <span className={css.providerName}>
          <strong>{row.name}</strong>
          <small>{NEXT_SERVICES[row.id] === undefined || row.connected ? makesLabel(row) : t(NEXT_SERVICES[row.id] as BarKey)}</small>
        </span>
        {draft !== undefined
          ? keyForm(row, draft)
          : row.signIn === true
            ? <span className={css.badge}>{t('brains.services.signIn')}</span>
            : (
              <>
                {row.connected && (
                  <button
                    type="button"
                    className={`${css.badge} ${css.badgeButton}`}
                    data-service-check={check}
                    title={`${t(`brains.services.check.${check}.detail`, { service: row.name })} ${t('brains.services.check.again')}`}
                    onClick={() => { void checkService(row) }}
                  >
                    {t(`brains.services.check.${check}`)}
                  </button>
                )}
                {row.connected && row.kind === 'chat' && (
                  <button type="button" className={css.rowLink} data-service-manage={row.id} onClick={() => { setProviderEditor(true) }}>
                    {t('brains.provider.manage')}
                  </button>
                )}
                <button
                  type="button"
                  className={css.rowLink}
                  onClick={() => { setServiceError(null); setServiceDraft({ id: row.id, kind: row.kind, place: 'list', value: '' }) }}
                >
                  {t(row.connected ? 'brains.services.change' : 'brains.services.connect')}
                </button>
              </>
            )}
      </div>
    )
  }

  /** A subscription the person signs in to, with the page that signs them in. */
  const planRow = (provider: ProviderState, name: string, detail: BarKey, action: BarKey): ReactNode => (
    <div key={provider.provider} className={css.providerRow} data-provider={provider.provider}>
      <span className={css.providerName}>
        <strong>{name}</strong>
        <small>{t(detail)}</small>
      </span>
      {provider.connected && <span className={css.badge}>{t('brains.provider.connected')}</span>}
      <a className={css.rowLink} href="/idealize/signin" target="_blank" rel="noreferrer">{t(action)}</a>
    </div>
  )

  /**
   * One view's row: the view's name, what runs it, how it is paid for, and the
   * one action that changes it. A row that can run says nothing about its
   * state; one that cannot says what it needs (JJ, 14 Dec 2026).
   */
  const viewRow = (view: 'coding' | 'chat' | '3d' | '3dChat' | 'studioChat' | 'sketch' | 'finish' | MediaSlot, row: {
    main: string
    note?: string | undefined
    status?: { text: string; state: string; ok: boolean } | undefined
    action?: ReactNode
    reveal?: ReactNode
  }): ReactNode => (
    <div className={css.viewRow} role="group" aria-label={t(`models.view.${view}`)} data-view={view} data-view-status={row.status?.state}>
      <strong className={css.viewName}>{t(`models.view.${view}`)}</strong>
      <span className={css.viewText}>
        <span className={css.viewMain} data-view-main="">{row.main}</span>
        {row.note !== undefined && <small className={css.viewNote} data-view-note="">{row.note}</small>}
        {row.status?.ok === false && <span className={css.viewWarn} data-view-state="">{row.status.text}</span>}
      </span>
      {row.action === undefined || row.action === false ? <span className={css.viewEnd} /> : row.action}
      {row.reveal}
    </div>
  )

  const modelRow = (view: 'chat' | OwnModelSpace): ReactNode => {
    const own = view === 'chat' ? undefined : state?.spaces?.[view] ?? null
    const choice = own === undefined ? chatDefault : own
    const chatRoute = choice === null ? undefined : state?.providers.find(row => row.provider === choice.provider)
    const chatViaGateway = choice?.provider.startsWith(GATEWAY_PREFIX) === true
    const chatFree = choice !== null && (chatRoute?.auth === 'free' || choice.model.endsWith(':free'))
    const chatConnected = choice !== null && chatRoute?.connected === true
      && !confirmedDown('chat', choice.provider)
      && !(chatRoute.auth === 'free' && checks['chat:freetokens'] === 'no-keys')
    const chatMain = (): string => {
      if (choice === null) return t('models.chat.none')
      const model = chatRoute?.auth === 'free' && choice.model === 'auto' ? t('brains.agent.freeAuto') : modelName(choice)
      return t('models.chat.main', { model, provider: providerName(choice.provider) })
    }
    const chatNote = (): string | undefined => {
      if (choice === null) return undefined
      if (chatViaGateway) return t('models.chat.gateway')
      if (chatFree) return t('models.chat.free')
      if (chatRoute?.auth === 'oauth') return t('models.coding.note')
      return t('models.chat.billed', { provider: providerName(choice.provider) })
    }
    const about = view === 'chat' || own === null || own === undefined
      ? undefined
      : own.automatic ? t(`models.${view}.automatic`) : view === 'studio' ? t('models.studio.briefs') : undefined
    return viewRow(view === 'studio' ? 'studioChat' : view === '3d' ? '3dChat' : view, {
      main: chatMain(),
      note: [about, chatNote()].filter(line => line !== undefined).join(' ') || undefined,
      status: state === null
        ? undefined
        : chatConnected
          ? { text: t('models.status.connected'), state: 'connected', ok: true }
          : { text: t('models.status.needsKey'), state: 'needs-key', ok: false },
      action: (
        <button type="button" className={css.rowLink} data-view-action={view === 'studio' ? 'studioChat' : view} onClick={() => { void refreshState(); setBrowsing(view) }}>
          {t('models.change')}
        </button>
      ),
    })
  }

  /** One kind Studio makes: the default model for it, who runs it, and the way to change it. */
  const mediaRow = (slot: MediaSlot): ReactNode => {
    const choice = slotChoice(slot)
    const ready = choice === null ? mediaModels(slot).length > 0 && studioOn.length > 0 : runs(choice.backend)
    return viewRow(slot, {
      main: choice === null ? t('models.media.best') : slotName(slot, choice),
      note: choice === null
        ? t('models.media.bestNote')
        : choice.backend === 'google' ? t('models.media.google') : t('models.media.through', { service: serviceLabel(choice.backend.replace(GATEWAY_PREFIX, '')) }),
      status: services === null || media === null
        ? undefined
        : ready
          ? { text: '', state: 'ready', ok: true }
          : { text: t('models.status.needsKey'), state: 'needs-key', ok: false },
      action: (
        <button type="button" className={css.rowLink} data-view-action={slot} onClick={() => { void refreshMedia(); setBrowsing(slot) }}>
          {t('models.change')}
        </button>
      ),
    })
  }

  /**
   * The 3D view's sketch or finish model (board 08): the default, its price,
   * and a short list to change it, with every other model one step further.
   */
  const shapeRow = (kind: keyof typeof SHAPE_ROWS): ReactNode => {
    const { fallback, fallbackName, shortlist, fits, keys } = SHAPE_ROWS[kind]
    const open = shapeOpen[kind]
    const setOpen = (next: (now: false | 'short' | 'all') => false | 'short' | 'all'): void => {
      setShapeOpen(now => ({ ...now, [kind]: next(now[kind]) }))
    }
    const preset = (media ?? []).find(row => row.id === kind)
    const candidates = (preset?.candidates ?? []).filter(candidate => fits(candidate.model.requiredInputs ?? []))
    const choice = preset?.model ?? fallback
    const chosen = candidates.find(candidate => candidate.backend === choice.backend && candidate.model.id === choice.model)
    const name = chosen === undefined ? fallbackName : cleanName(chosen.model.name)
    const price = shapePrice(chosen?.model.price)
    const listed: readonly string[] = shortlist
    const shown = open === 'all' ? candidates : candidates.filter(candidate => listed.includes(candidate.model.id))
      .sort((left, right) => listed.indexOf(left.model.id) - listed.indexOf(right.model.id))
    const save = async (backend: string, model: string): Promise<void> => {
      const ok = await post('/idealize/brains/media', { id: kind, model: { backend, model } })
      setStatus(ok ? t(keys.saved, { model: cleanName(candidates.find(one => one.model.id === model)?.model.name ?? model) }) : t('models.chat.failed'))
      if (!ok) return
      notifyBrainsChanged()
      await refreshMedia()
    }
    return viewRow(kind, {
      main: price === undefined ? name : t(keys.main, { model: name, price }),
      note: t(keys.note),
      status: services === null || media === null
        ? undefined
        : runs(choice.backend) ? { text: '', state: 'ready', ok: true } : { text: t('models.status.needsKey'), state: 'needs-key', ok: false },
      action: (
        <button
          type="button" className={css.rowLink} aria-expanded={open !== false} data-view-action={kind}
          onClick={() => { void refreshMedia(); setOpen(now => now === false ? 'short' : false) }}
        >
          {t('models.change')}
        </button>
      ),
      reveal: open !== false && (
        <div className={css.viewReveal} role="radiogroup" aria-label={t(keys.choose)} data-sketch-models={kind}>
          {shown.length === 0 && <span className={css.viewNote}>{t(keys.none)}</span>}
          {shown.map((candidate) => {
            const each = shapePrice(candidate.model.price)
            return (
              <label key={`${candidate.backend} ${candidate.model.id}`} className={css.choice} data-sketch-model={candidate.model.id}>
                <input
                  type="radio" name={`idealize-${kind}-model`} value={candidate.model.id}
                  checked={candidate.backend === choice.backend && candidate.model.id === choice.model}
                  onChange={() => { void save(candidate.backend, candidate.model.id) }}
                />
                <span>
                  {cleanName(candidate.model.name)}
                  <small className={css.viewNote}>
                    {each === undefined
                      ? t('models.media.through', { service: serviceLabel(candidate.backend) })
                      : t(keys.each, { service: serviceLabel(candidate.backend), price: each })}
                  </small>
                </span>
              </label>
            )
          })}
          {open === 'short' && candidates.length > shown.length && (
            <button type="button" className={css.rowLink} data-sketch-other="" onClick={() => { setOpen(() => 'all') }}>
              {t(keys.other)}
            </button>
          )}
        </div>
      ),
    })
  }

  /** One "Add another model" row: a title, one sentence, and its action. */
  const addRow = (id: string, title: BarKey, detail: BarKey, action: ReactNode): ReactNode => (
    <div className={css.providerRow} data-models-add={id}>
      <span className={css.providerName}>
        <strong>{t(title)}</strong>
        <small>{t(detail)}</small>
      </span>
      {action}
    </div>
  )

  const codingInstalled = currentChoice?.entry.installed
  const installedChoices = codingChoices.filter(choice => choice.entry.installed === true)
  const keysConnected = connectedPlans.length > 0 || connectedServices.length > 0

  return (
    <div className={css.root}>
      <header className={css.header}>
        <h2 className={css.title}>{t('models.title')}</h2>
      </header>

      <div className={css.body}>
        <SectionHead title={t('models.views.title')} />
        <div className={css.list} data-models-views="">
          {viewRow('coding', launches === null
            ? { main: t('models.coding.desktop') }
            : {
              main: launches.default.trim() === ''
                ? t('models.coding.none')
                : t('models.coding.main', { app: currentChoice?.label ?? launches.default }),
              note: launches.default.trim() === '' ? undefined : t('models.coding.note'),
              status: codingInstalled === true
                ? { text: t('models.coding.installed'), state: 'installed', ok: true }
                : codingInstalled === false || launches.default.trim() === ''
                  ? { text: t('models.coding.notInstalled'), state: 'not-installed', ok: false }
                  : undefined,
              action: (
                <button type="button" className={css.rowLink} aria-expanded={codingOpen} data-view-action="coding" onClick={() => { setCodingOpen(open => !open) }}>
                  {t('models.change')}
                </button>
              ),
              reveal: codingOpen && (
                <div className={css.viewReveal} role="radiogroup" aria-label={t('models.coding.choose')} data-coding-apps="">
                  {installedChoices.length === 0 && <span className={css.viewNote}>{t('models.coding.noneInstalled')}</span>}
                  {installedChoices.map(choice => (
                    <label key={choice.key} className={css.choice}>
                      <input
                        type="radio"
                        name="idealize-coding-app"
                        value={choice.key}
                        checked={choice.entry.command === launches.default}
                        onChange={() => { void saveLaunch(choice.entry.command, choice.label) }}
                      />
                      {choice.label}
                    </label>
                  ))}
                </div>
              ),
            })}
          {modelRow('chat')}
          <div className={css.studioBlock} role="group" aria-label={t('models.view.3d')} data-view="3d">
            <strong className={css.viewName}>{t('models.view.3d')}</strong>
            <div className={css.studioLines}>
              {modelRow('3d')}
              {shapeRow('sketch')}
              {shapeRow('finish')}
            </div>
          </div>
          <div className={css.studioBlock} role="group" aria-label={t('models.view.studio')} data-view="studio" data-view-status={services === null ? undefined : studioOn.length > 0 ? 'ready' : 'needs-key'}>
            <strong className={css.viewName}>{t('models.view.studio')}</strong>
            <div className={css.studioLines}>
              {modelRow('studio')}
              {MEDIA_SLOTS.map(slot => <Fragment key={slot}>{mediaRow(slot)}</Fragment>)}
              {studioBilled !== undefined && <small className={css.studioNote} data-studio-billed="">{studioBilled}</small>}
              {studioMissing.map(({ id, row }) => (
                <div key={id} className={css.studioKey} data-studio-add={id}>
                  <small className={css.viewNote}>{studioAdd(id)}</small>
                  {draftAt(row, 'studio') === undefined
                    ? (
                      <button
                        type="button"
                        className={css.rowLink}
                        aria-label={t('models.studio.addKeyFor', { service: serviceLabel(id) })}
                        onClick={() => { setServiceError(null); setServiceDraft({ id: row.id, kind: row.kind, place: 'studio', value: '' }) }}
                      >
                        {t('models.studio.addKey')}
                      </button>
                    )
                    : <div className={css.studioKeyForm} data-studio-key={row.id}>{keyForm(row, draftAt(row, 'studio') as ServiceDraft)}</div>}
                </div>
              ))}
            </div>
          </div>
        </div>

        <SectionHead title={t('models.add.title')} />
        <div className={css.list} data-models-add-list="">
          {addRow('subscription', 'models.add.subscription', 'models.add.subscriptionDetail', (
            <button type="button" className={css.rowLink} aria-expanded={subscriptionsOpen} data-models-add-action="subscription" onClick={() => { setSubscriptionsOpen(open => !open) }}>
              {t('models.add')}
            </button>
          ))}
          {subscriptionsOpen && (
            <div className={css.addReveal} data-models-subscriptions="">
              {launches === null && <div className={css.emptyRow}>{t('models.coding.desktop')}</div>}
              {codingChoices.map(choice => (
                <div key={choice.key} className={css.providerRow} data-coding-app={choice.key} data-coding-app-installed={choice.entry.installed === true ? '' : undefined}>
                  <span className={css.providerName}>
                    <strong>{choice.label}</strong>
                    <small>
                      {choice.entry.installed === true
                        ? t('models.subscription.installed', { command: choice.entry.command.split(' ')[0] ?? '' })
                        : choice.entry.installed === false ? t('models.subscription.missing') : t('models.subscription.unknown')}
                    </small>
                  </span>
                  {choice.entry.installed === true && choice.entry.command !== launches?.default && (
                    <button type="button" className={css.rowLinkWide} data-coding-app-use={choice.key} onClick={() => { void saveLaunch(choice.entry.command, choice.label) }}>
                      {t('models.subscription.use')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {addRow('key', 'models.add.key', 'models.add.keyDetail', (
            <button
              type="button"
              className={css.rowLink}
              aria-expanded={keysOpen}
              data-models-add-action="key"
              onClick={() => { setKeysOpen(open => !open); setServiceDraft(null) }}
            >
              {t(keysConnected ? 'models.manage' : 'models.add')}
            </button>
          ))}
          {keysOpen && (
            <div className={css.addReveal} data-models-keys="" data-services="">
              {keysConnected && <div className={css.groupRow}>{t('brains.accounts.connected')}</div>}
              {connectedPlans.map(provider => planRow(provider, providerName(provider.provider), 'models.coding.note', 'brains.provider.manage'))}
              {connectedServices.map(row => <Fragment key={`${row.kind}:${row.id}`}>{serviceRow(row)}</Fragment>)}
              {(nextPlans.length > 0 || nextServices.length > 0) && <div className={css.groupRow} data-accounts-next="">{t('brains.accounts.next')}</div>}
              {nextPlans.map(provider => planRow(provider, t(PLAN_NAMES[provider.provider] as BarKey), 'brains.accounts.plan', 'brains.agent.signIn'))}
              {nextServices.map(row => <Fragment key={`${row.kind}:${row.id}`}>{serviceRow(row)}</Fragment>)}
              <div className={css.accountsSearch}>
                <button
                  type="button"
                  className={css.rowLinkWide}
                  aria-expanded={adding}
                  data-services-add=""
                  onClick={() => { setAdding(value => !value); setServiceDraft(null) }}
                >
                  {t('brains.accounts.searchAll', { count: (services ?? []).length })}
                </button>
                {/* A keys file connects several services at once: the route an
                    organisation's keys arrive by, for anyone who did not open
                    the file itself. */}
                <input
                  ref={keysFileField}
                  type="file"
                  accept=".idealizekeys,application/json"
                  hidden
                  data-services-keys-file=""
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file !== undefined) void importKeysFile(file)
                  }}
                />
                <button type="button" className={css.rowLinkWide} data-services-import="" onClick={() => keysFileField.current?.click()}>
                  {t('brains.services.import')}
                </button>
                {/* The advanced route stays reachable and stays marked: it is the
                    only path that asks for a web address, and asking for one is
                    what made adding a service hard. */}
                <button type="button" className={css.rowLinkWide} data-services-advanced="" onClick={() => { setAdding(false); setProviderEditor(true) }}>
                  {t('brains.services.advanced')}
                </button>
              </div>
              {adding && (
                <div data-services-all="">
                  {visibleServices.length === 0 && otherPlans.length === 0 && serviceQuery === '' && nextServices.length === 0 && (
                    <div className={css.emptyRow}>{t('brains.services.none')}</div>
                  )}
                  <label className={css.serviceSearch}>
                    <span className={css.visuallyHidden}>{t('brains.accounts.searchLabel')}</span>
                    <input
                      type="search"
                      className={css.textInput}
                      placeholder={t('brains.accounts.searchLabel')}
                      value={serviceQuery}
                      data-services-search=""
                      onChange={(event) => { setServiceQuery(event.target.value) }}
                    />
                  </label>
                  {otherPlans.filter(provider => matchesQuery(providerName(provider.provider)))
                    .map(provider => planRow(provider, providerName(provider.provider), 'brains.accounts.plan', 'brains.agent.signIn'))}
                  {/* The media services lead under their own label. Unlabelled,
                      thirty chat routes bury the handful that make images, video
                      or sound, which is what a person opening this list came for. */}
                  {visibleServices.map((row, index) => {
                    const previous = visibleServices[index - 1]
                    const heading = previous !== undefined && generates(row) === generates(previous)
                      ? undefined
                      : t(generates(row) ? 'brains.services.groupMedia' : 'brains.services.groupChat')
                    return (
                      <Fragment key={`${row.kind}:${row.id}`}>
                        {heading !== undefined && <div className={css.groupRow} data-service-group={generates(row) ? 'media' : 'chat'}>{heading}</div>}
                        {serviceRow(row)}
                      </Fragment>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {addRow('free', 'models.add.free', 'models.add.freeDetail', (
            <a className={css.rowLink} href="/idealize/freetokens" target="_blank" rel="noreferrer" data-models-add-action="free" onClick={turnOnFree}>
              {t(freeIsDefault ? 'models.manage' : 'models.turnOn')}
            </a>
          ))}
          <GatewayRow t={t} />
        </div>

        <SectionHead title={t('models.approved.title')} />
        <div className={css.list} data-models-approved="">
          {approved.length === 0 && <div className={css.emptyRow} data-models-approved-empty="">{t('models.approved.empty')}</div>}
          {approved.map(model => (
            <div key={model.key} className={css.providerRow} data-approved={model.key}>
              <span className={css.providerName}>
                <strong>{model.name}</strong>
                <small>{t('models.approved.note', { backend: backendName(model.backend) })}</small>
              </span>
              <button type="button" className={css.rowLink} data-approved-ask={model.key} onClick={() => { void askAgain(model) }}>
                {t('models.approved.askAgain')}
              </button>
            </div>
          ))}
        </div>

        {status !== '' && <p className={css.status} role="status">{status}</p>}
        <RecentModelChanges t={t} />
      </div>

      {browsing && (
        <ModelBrowser
          kind={browsingSlot === undefined ? 'chat' : SLOT_MAKES[browsingSlot]}
          spaceLabel={t(browsing === 'studio' ? 'models.studio.chatLabel' : `models.view.${browsing}`)}
          allowDefault={browsing !== 'chat'}
          models={browsingSlot !== undefined
            ? (media === null ? null : mediaModels(browsingSlot))
            : chatDetails === null ? null : chatBrowserModels()}
          current={browsingSlot !== undefined
            ? refValue(slotChoice(browsingSlot))
            : browserChoice === null ? '' : `${browserChoice.provider} ${browserChoice.model}`}
          t={t}
          ratings={ratings}
          onRate={(model, tag, stars) => { void rate(model, tag, stars) }}
          fetchExample={fetchExample}
          onClose={() => { setBrowsing(false) }}
          onApply={(value) => { void applyDefault(value) }}
        />
      )}

      {providerEditor && (
        <div className={css.scrim}>
          <div className={css.sheet} role="dialog" aria-label={t('brains.metered.title')}>
            <div className={css.sheetHead}>
              <div className={css.sheetTitle}>{t('brains.metered.title')}</div>
              <div className={css.sheetDetail}>{t('brains.metered.editorDetail')}</div>
            </div>
            <div className={css.hosted}>
              <host.models.Component {...host.models.props} />
            </div>
            <div className={css.sheetActions}>
              <button
                type="button"
                className={css.primary}
                onClick={() => {
                  setProviderEditor(false)
                  notifyBrainsChanged()
                  void refreshState()
                  void refreshMedia()
                }}
              >
                {t('brains.done')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
