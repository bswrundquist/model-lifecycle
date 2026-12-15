import { promoteDataPlugin } from './server/promoteData'
import { pipelineRepositoryPlugin } from './server/pipelineRepository'
import { defineConfig } from 'vite'
import { entryPages } from './server/entryPages'
import { pipelinePlugin } from './server/pipelineApi'
import { vertexPlugin } from './server/vertex'
import { patientHoldoutPlugin } from './server/patientHoldout'
import { sourceDataPlugin } from './server/sourceData'
import { releaseConsumerPlugin } from './server/releaseConsumer'
import { externalMeasurementPlugin } from './server/externalMeasurement'
import { environmentRunsPlugin } from './server/environmentRuns'
import { inferencePlugin } from './server/inference'
import { verificationPlugin } from './server/verification'
import { workspacePlugin } from './server/workspace'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [
    react(),
    entryPages(),
    workspacePlugin(),
    verificationPlugin(),
    inferencePlugin(),
    environmentRunsPlugin(),
    promoteDataPlugin(),
    releaseConsumerPlugin(),
    externalMeasurementPlugin(),
    pipelineRepositoryPlugin(),
    pipelinePlugin(),
    vertexPlugin(),
    sourceDataPlugin(),
    patientHoldoutPlugin(),
  ],
  server: {
    proxy: {
      '/api/wb': {
        target: 'http://127.0.0.1:4380',
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (out, req) => {
            const host = req.headers.host ?? ''
            if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) && req.headers.origin === 'http://' + host)
              out.setHeader('origin', 'http://127.0.0.1:4380')
            else if (req.headers.origin) out.setHeader('origin', 'null')
          })
        },
      },
    },
    fs: {
      // Only the public resource names in infra/environments.json are used by the browser.
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem}',
        '**/.git/**',
        '**/infra/!(environments.json|stage-bindings.json|approved-comparisons.json|hospitalization-auc-specs.json)',
        '**/infra/*/**',
      ],
    },
  },
})
