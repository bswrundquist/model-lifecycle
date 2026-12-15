/** The reverse proxy authenticates same-origin requests. Never keep bearer tokens in browser storage. */
export class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const timeout = signal ?? AbortSignal.timeout(180_000)
  const response = await fetch('/api/wb/' + path, {
    method: body == null ? 'GET' : 'POST',
    headers: body == null ? {} : { 'Content-Type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: timeout,
  }).catch(cause => {
    if (timeout.aborted && timeout.reason?.name === 'AbortError') throw cause
    const problem = timeout.reason?.name === 'TimeoutError' ? 'The request timed out.' : 'The workbench could not reach the API.'
    const next = path === 'command' || path === 'import'
      ? 'The change may already have been saved. Refresh and check its status before retrying.'
      : 'Check the connection and try again.'
    throw new RequestError(problem + ' ' + next, 0)
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || result == null) {
    const fallback = response.status === 403 ? 'You do not have access to this resource.'
      : response.status === 401 ? 'Sign in through the configured identity gateway and reload this page.'
      : 'Could not read the workbench response. Check the API connection and try again.'
    const message = typeof result?.error === 'string' ? result.error : fallback
    const id = response.headers.get('x-request-id')
    const showId = response.status >= 500 && id && /^[A-Za-z0-9_-]{1,80}$/.test(id) && !message.includes(id)
    throw new RequestError(message + (showId ? ' Support ID ' + id : ''), response.status)
  }
  return result
}

export const artifactUrl = (runId: string, index: number, download = false) =>
  '/api/wb/artifact/' + encodeURIComponent(runId) + '/' + index + (download ? '?download=1' : '')
