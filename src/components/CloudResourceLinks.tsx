import { useState } from 'react'
import { ArrowUpRight, ChevronRight, Copy } from 'lucide-react'
import { resourcesFor, usesExampleResources } from '../domain/cloud'
import type { Project } from '../domain/types'
import { useCopy } from './ui'
import { useWorkspace } from './workspace'

interface ResourceRowProps {
  label: string
  value: string
  preview?: string
  copyLabel?: string
  href?: string
  openLabel?: string
}

function ResourceRow({
  label,
  value,
  preview,
  copyLabel = label,
  href,
  openLabel,
}: ResourceRowProps) {
  const copy = useCopy()
  const { notify } = useWorkspace()
  const [manualValue, setManualValue] = useState('')
  const content = (
    <>
      <span className="cloud-resource-label">
        {label}
        {href && <ArrowUpRight size={12} aria-hidden="true" />}
      </span>
      <code className="cloud-resource-value">
        <bdi dir="ltr">{preview || value || 'Not set'}</bdi>
      </code>
    </>
  )
  async function copyValue() {
    try {
      await copy(value, copyLabel)
      setManualValue('')
    } catch {
      setManualValue(value)
      notify('Clipboard unavailable. Select and copy the full value.')
    }
  }
  return (
    <div className="cloud-resource">
      {href ? (
        <a
          className="cloud-resource-main"
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={openLabel + ' · '+label+' '+(preview||value)+' (opens in a new tab)'}
          title={value}
        >
          {content}
        </a>
      ) : (
        <div className="cloud-resource-main" title={value}>
          {content}
        </div>
      )}
      {value && (
        <button
          type="button"
          className="cloud-icon"
          onClick={copyValue}
          aria-label={'Copy ' + copyLabel}
          title={'Copy ' + value}
        >
          <Copy size={14} aria-hidden="true" />
        </button>
      )}
      {value && manualValue === value && (
        <input
          className="cloud-manual-copy"
          autoFocus
          readOnly
          value={value}
          aria-label={'Select ' + copyLabel + ' to copy manually'}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
    </div>
  )
}

function bucketPreview(name: string, projectId: string) {
  return name.startsWith(projectId + '-') && projectId ? '…' + name.slice(projectId.length) : name
}

export function CloudResourceLinks({ project }: { project: Project }) {
  const { resourceStage } = useWorkspace()
  const [details, setDetails] = useState(false)
  const {
    pipelineProjectId,
    bucketProjectId,
    bucketName,
    artifactBucket,
    artifactProjectId,
    bigQueryProjectId,
    bigQueryDataset,
    region,
    bigQueryJobProjectId,
  } = resourcesFor(project, resourceStage)
  const example = usesExampleResources(project, resourceStage)
  const storage = 'https://console.cloud.google.com/storage/browser'
  const projectQuery = (id: string) => (id ? '?project=' + encodeURIComponent(id) : '')
  const sharedProject =
    pipelineProjectId &&
    bucketProjectId === pipelineProjectId &&
    [artifactProjectId, bigQueryProjectId, bigQueryJobProjectId].every(
      (id) => !id || id === pipelineProjectId,
    )
  const dataProjectRow = (
    <ResourceRow
      label="Data bucket project"
      value={bucketProjectId}
      copyLabel="data bucket project ID"
      href={!example && bucketProjectId ? storage + projectQuery(bucketProjectId) : undefined}
      openLabel={'Open Cloud Storage in ' + bucketProjectId}
    />
  )
  return (
    <details className="cloud-link-list" data-expanded={details}>
      <summary>Cloud links and resource IDs</summary>
      {example && <small className="cloud-example">Example resources</small>}
      <div key={project.id + '/' + resourceStage} className="cloud-resources">
        <ResourceRow
          label={sharedProject ? 'GCP project' : 'Vertex project'}
          value={pipelineProjectId}
          copyLabel="Vertex project ID"
          openLabel={'Open Vertex AI Pipelines in ' + pipelineProjectId}
          href={
            !example && pipelineProjectId
              ? 'https://console.cloud.google.com/agent-platform/pipelines/runs' +
                projectQuery(pipelineProjectId)
              : undefined
          }
        />
        {(!bucketProjectId || bucketProjectId !== pipelineProjectId) && dataProjectRow}
        {bucketName && (
          <ResourceRow
            label="Data bucket"
            value={'gs://' + bucketName}
            preview={details ? undefined : bucketPreview(bucketName, bucketProjectId)}
            copyLabel="data bucket URI"
            openLabel={'Open data bucket ' + bucketName}
            href={
              example
                ? undefined
                : storage + '/' + encodeURIComponent(bucketName) + projectQuery(bucketProjectId)
            }
          />
        )}
        {artifactBucket && artifactProjectId !== pipelineProjectId && (
          <ResourceRow
            label="Artifact project"
            value={artifactProjectId}
            copyLabel="artifact project ID"
          />
        )}
        {artifactBucket && (
          <ResourceRow
            label="Model artifacts"
            value={'gs://' + artifactBucket}
            preview={details ? undefined : bucketPreview(artifactBucket, artifactProjectId)}
            copyLabel="artifact bucket URI"
            openLabel={'Open artifact bucket ' + artifactBucket}
            href={
              example
                ? undefined
                : storage +
                  '/' +
                  encodeURIComponent(artifactBucket) +
                  projectQuery(artifactProjectId)
            }
          />
        )}
        {bigQueryProjectId && (
          <ResourceRow
            label="BigQuery dataset"
            value={[bigQueryProjectId, bigQueryDataset].filter(Boolean).join('.')}
            copyLabel="BigQuery dataset"
            preview={
              !details && bigQueryProjectId === pipelineProjectId ? bigQueryDataset : undefined
            }
            openLabel={'Open BigQuery dataset ' + bigQueryDataset}
            href={
              !example && bigQueryDataset
                ? 'https://console.cloud.google.com/bigquery?' +
                  new URLSearchParams({
                    project: bigQueryProjectId,
                    p: bigQueryProjectId,
                    d: bigQueryDataset,
                    page: 'dataset',
                  })
                : undefined
            }
          />
        )}
        <button
          type="button"
          className="cloud-disclosure"
          aria-expanded={details}
          aria-controls="cloud-resource-details"
          onClick={() => setDetails(!details)}
        >
          <ChevronRight size={13} aria-hidden="true" /> Resource details
        </button>
        <div id="cloud-resource-details" hidden={!details}>
          {bucketProjectId && bucketProjectId === pipelineProjectId && dataProjectRow}
          {region && <ResourceRow label="Vertex region" value={region} copyLabel="Vertex region" />}
          {bigQueryJobProjectId && (
            <ResourceRow
              label="BigQuery job project"
              value={bigQueryJobProjectId}
              copyLabel="BigQuery job project ID"
            />
          )}
        </div>
      </div>
    </details>
  )
}
