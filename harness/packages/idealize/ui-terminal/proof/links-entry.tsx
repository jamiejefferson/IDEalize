/**
 * Browser entry of the terminal links proof (bundled by `links-proof.mts`,
 * never shipped): the REAL {@link TerminalView} over a stand-in PTY whose
 * output the driver writes, with a stand-in file viewer that knows a fixed
 * set of files and answers after a delay, as the host route does. Opened
 * files and web addresses are recorded on `window.__links`.
 */
import { createRoot } from 'react-dom/client'
import conversation from '../../../client/ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { setTerminalFileViewer, TerminalView } from '../src/client/TerminalView.tsx'
import type { StreamEvent, TerminalTransport } from '../src/client/TerminalView.tsx'

let emit: ((event: StreamEvent) => void) | undefined
const proof = {
  opened: [] as string[],
  files: [] as string[],
  cols: 0,
  write: (data: string) => { emit?.({ kind: 'data', data }) },
}
;(window as unknown as { __links: typeof proof }).__links = proof
window.open = ((address: string) => { proof.opened.push(address); return null }) as typeof window.open

const viewer = {
  shows: (path: string) => path.endsWith('.md'),
  open: (path: string) => { proof.opened.push(path) },
  openers: async (paths: readonly string[]) => {
    await new Promise(resolve => setTimeout(resolve, 40))
    return paths.map(path => proof.files.includes(path) ? () => { proof.opened.push(path) } : undefined)
  },
}
setTerminalFileViewer(() => viewer)

const transport: TerminalTransport = {
  open: (input) => { proof.cols = input.cols; return Promise.resolve({ id: 'proof' }) },
  stream: (_id, onEvent) => { emit = onEvent; return () => { emit = undefined } },
  input: () => {},
  resize: (_id, cols) => { proof.cols = cols },
  close: () => Promise.resolve(),
}

createRoot(document.getElementById('stage')!).render(
  <div className={conversation.root} data-phase="active" data-idealize-surface="chat">
    <div className={conversation.scrollBody}>
      <div data-slot="conversation.session" style={{ display: 'contents' }}>
        <div className={conversation.viewArea}>
          <div data-slot="conversation.view" style={{ display: 'contents' }}>
            <TerminalView sessionId="proof" cwd="/proj" transport={transport} t={(key: string) => key} />
          </div>
        </div>
      </div>
    </div>
  </div>,
)
