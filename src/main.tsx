import { Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/wght.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './theme.css'
import './styles.css'
import App from './App'
import {
  browserRecoveryOptions,
  exportOriginal,
  initialize,
  useSharedAfterRecovery,
  workspaceMode,
} from './domain/store'

class WorkspaceBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main className="startup-error">
        <h1>Couldn’t open this view</h1>
        <p>Reload to get the current workspace and application version.</p>
        <div className="actions wrap">
          <button className="btn primary" onClick={() => location.reload()}>
            Reload workspace
          </button>
          <button
            className="btn secondary"
            onClick={() => {
              history.replaceState(null, '', '#/projects')
              location.reload()
            }}
          >
            All Projects
          </button>
        </div>
      </main>
    )
  }
}

const root = createRoot(document.getElementById('root')!)
async function openWorkspace() {
  try {
    await initialize()
    root.render(
      <WorkspaceBoundary>
        <App />
      </WorkspaceBoundary>,
    )
  } catch (error) {
    const recovery = browserRecoveryOptions()
    root.render(
      <main className="startup-error">
        <h1>Workspace unavailable</h1>
        <p>{error instanceof Error ? error.message : 'Browser storage is unavailable.'}</p>
        <div className="actions wrap">
          <button className="btn primary" onClick={() => location.reload()}>
            Retry
          </button>
          {workspaceMode === 'live' && (
            <a className="btn secondary" href="/?workspace=demo">
              Open local demo
            </a>
          )}
          {recovery.backup && (
            <button className="btn secondary" onClick={() => exportOriginal()}>
              Download browser backup
            </button>
          )}
          {recovery.legacy && (
            <>
              <button className="btn secondary" onClick={() => exportOriginal(true)}>
                Download latest browser copy
              </button>
              <button className="btn secondary" onClick={useSharedAfterRecovery}>
                Preserve browser copy and open shared history
              </button>
            </>
          )}
        </div>
      </main>,
    )
  }
}
void openWorkspace()
