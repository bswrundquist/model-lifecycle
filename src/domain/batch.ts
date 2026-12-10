export type BatchInput = { base_uri: string; dates: string[] } | { paths: string[] }

function calendarDate(value: string) {
  const day = new Date(value + 'T00:00:00Z')
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    value.startsWith('0000-') ||
    !Number.isFinite(day.valueOf()) ||
    day.toISOString().slice(0, 10) !== value
  )
    throw Error('Use a calendar date in YYYY-MM-DD format. Check ' + value + '.')
  return value
}

function literalGcs(value: string) {
  if (
    !/^gs:\/\/[^/\s]+(?:\/[^\s]*)?$/.test(value) ||
    /[*?\[\]{}]/.test(value) ||
    value.split('/').some((part) => part === '.' || part === '..')
  )
    throw Error('Enter a literal gs:// path without wildcards. Check ' + value + '.')
  return value
}

export function eventDate(path: string) {
  const parts = path
    .slice(5)
    .split('/')
    .slice(1)
    .filter((part) => part.startsWith('event_date='))
  if (parts.length > 1) throw Error('Multiple event_date partitions in ' + path + '.')
  return parts.length ? calendarDate(parts[0].slice('event_date='.length)) : undefined
}

export function resolveBatch(input: BatchInput): { selection: BatchInput; paths: string[] } {
  if ('dates' in input) {
    const base = literalGcs(input.base_uri.trim()).replace(/\/+$/, '')
    if (base.includes('#') || eventDate(base) || base.endsWith('.parquet'))
      throw Error('Use the GCS folder above the event_date partitions.')
    if (!input.dates.length) throw Error('Enter at least one partition date.')
    const dates = [...new Set(input.dates.map(calendarDate))].sort()
    return {
      selection: { base_uri: base, dates },
      paths: dates.map((d) => base + '/event_date=' + d + '/'),
    }
  }
  if (!input.paths.length) throw Error('Enter at least one GCS path.')
  const paths = [...new Set(input.paths)].sort()
  for (const path of paths) {
    literalGcs(path)
    const key = path.slice(5).split('/').slice(1).join('/')
    if (!key || !((key.endsWith('/') && !key.includes('#')) || /^[^#]+\.parquet(?:#\d+)?$/.test(key)))
      throw Error('Use a Parquet file or a folder ending in /. Check ' + path + '.')
    eventDate(path)
  }
  return { selection: { paths }, paths }
}
