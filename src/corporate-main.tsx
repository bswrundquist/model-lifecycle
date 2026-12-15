import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/wght.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './theme.css'
import './styles.css'
import Workbench from './workbench/Workbench'
async function openWorkbench() {
  if (location.protocol === 'http:' && location.hostname === '127.0.0.1' && location.hash.startsWith('#connect=')) {
    // Exchange the one-time launch code before mounting or copying deep links.
    const code = location.hash.slice('#connect='.length)
    history.replaceState(null, '', '/')
    await fetch('/api/connect', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }), redirect: 'error', signal: AbortSignal.timeout(5000),
    }).catch(() => undefined)
  }
  createRoot(document.getElementById('root')!).render(<Workbench />)
}
void openWorkbench()
