/** Schedule the next read after the previous one finishes. Catch up when the tab returns. */
export function pollWhileVisible(
  read: (signal: AbortSignal) => Promise<number | undefined>,
  onError: (error: unknown) => void,
): () => void {
  const controller = new AbortController()
  let timer: number | undefined
  let running = false
  let retryDelay = 15000

  async function poll() {
    clearTimeout(timer)
    if (running || document.hidden || controller.signal.aborted) return
    running = true
    let next: number | undefined
    try {
      next = await read(controller.signal)
      retryDelay = 15000
    } catch (error) {
      if (!controller.signal.aborted) onError(error)
      next = retryDelay
      retryDelay = Math.min(300000, retryDelay * 2)
    } finally {
      running = false
      if (next !== undefined && !document.hidden && !controller.signal.aborted)
        timer = window.setTimeout(poll, next)
    }
  }
  document.addEventListener('visibilitychange', poll)
  window.addEventListener('online', poll)
  void poll()
  return () => {
    controller.abort()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', poll)
    window.removeEventListener('online', poll)
  }
}
