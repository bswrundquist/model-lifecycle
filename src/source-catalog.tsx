import { createRoot } from 'react-dom/client'
import { ArrowLeft } from 'lucide-react'
import { returnToApp } from './domain/sourceData'
import { SourceCatalogView } from './views/SourceData'
import '@fontsource-variable/inter/wght.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './theme.css'
import './styles.css'

/** The standalone catalog at /source-data/. Inside the app, Source Data opens as a page of the selected model. */
function Catalog() {
  const params = new URLSearchParams(location.search)
  const returnHref = returnToApp(params.get('from'))
  const projectHref = returnHref.match(
    /^(.*#\/[\w%-]+)\/(?:data|overview|pipelines|verification|challengers|experiments|models|promotion|environments|decisions|spaces|settings)(?:\/.*)?$/,
  )?.[1]
  return (
    <>
      <header className="catalog-bar">
        <div>
          <span>
            <img src="/mark.svg" alt="" />
            Source Data
          </span>
          <a href={returnHref}>
            <ArrowLeft size={15} aria-hidden="true" /> Back to Model Lifecycle
          </a>
        </div>
      </header>
      <main className="source-catalog">
        <SourceCatalogView
          initialEnvironment={params.get('environment')}
          focusMonitoring={location.hash === '#monitoring'}
          datasetsHref={projectHref && projectHref + '/data'}
        />
      </main>
    </>
  )
}

createRoot(document.getElementById('root')!).render(<Catalog />)
