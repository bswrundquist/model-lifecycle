import { resolve } from 'node:path'
import type { Plugin } from 'vite'

const pages = [
  {
    file: 'workbench/index.html',
    title: 'Model Lifecycle · Portfolio',
    description: 'Review models, retrain in approved environments and verify handoffs.',
    script: '/src/corporate-main.tsx',
  },
  {
    file: 'index.html',
    title: 'Model Lifecycle',
    description: 'Compare a pipeline’s challenger with the project champion, inspect promotion evidence, and export a versioned model handoff.',
    script: '/src/main.tsx',
  },
  {
    file: 'source-data/index.html',
    title: 'Source Data Catalog',
    description: 'Browse available source feeds, monthly Parquet files, and published dataset snapshots.',
    script: '/src/source-catalog.tsx',
  },
]

function documentFor(page: typeof pages[number]) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="theme-color" content="#182C3A" />
    <meta name="description" content="${page.description}" />
    <link rel="icon" href="/mark.svg" />
    <title>${page.title}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${page.script}"></script>
  </body>
</html>`
}

export function entryPages(workbenchOnly = false): Plugin {
  const inputs = workbenchOnly ? pages.filter(page => page.file === 'workbench/index.html') : pages
  const documents = new Map<string, string>()
  let root: string
  return {
    name: 'workspace-entry-pages',
    config: () => ({ build: { rollupOptions: { input: inputs.map(page => page.file) } } }),
    configResolved(config) {
      root = config.root
      for (const page of pages) documents.set(resolve(root, page.file), documentFor(page))
    },
    resolveId(source, _importer, { isEntry }) {
      if (isEntry && documents.has(resolve(root, source))) return resolve(root, source)
    },
    load(id) {
      return documents.get(id)
    },
    configureServer(server) {
      // Vite rewrites page requests to /index.html after serving assets and APIs.
      return () => server.middlewares.use(async (req, res, next) => {
        if (req.url !== '/index.html' || (req.method !== 'GET' && req.method !== 'HEAD')) return next()
        const path = req.originalUrl?.split('?')[0]
        const page = pages.find(({ file }) => {
          const directory = '/' + file.slice(0, -'index.html'.length)
          return path === '/' + file || path === directory || path === directory.slice(0, -1)
        }) ?? pages[1]
        try {
          const html = await server.transformIndexHtml('/' + page.file, documentFor(page), req.originalUrl)
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          res.end(req.method === 'HEAD' ? undefined : html)
        } catch (error) {
          next(error)
        }
      })
    },
  }
}
