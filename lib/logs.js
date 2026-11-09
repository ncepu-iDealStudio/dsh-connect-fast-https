/**
 * Filter a bounded log read.
 *
 * Log lines are data. A line that looks like an instruction is returned as a
 * log record and is never turned into a command.
 *
 * @module dsh-connect-fast-https/lib/logs
 */

/**
 * @param {string} text Bounded file text. The caller already capped the bytes.
 * @param {object} query
 * @param {number} [query.limit]
 * @param {string} [query.since]
 * @param {string} [query.until]
 * @param {string} [query.status]
 * @param {string} [query.host]
 * @param {string} [query.path]
 * @param {number} [query.maxLines]
 */
export function filterLogs(text, query) {
  const maxLines = clamp(query.maxLines ?? query.limit ?? 200, 1, 1000)
  const limit = clamp(query.limit ?? maxLines, 1, maxLines)
  /** @type {Record<string, unknown>[]} */
  const matched = []
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim().length === 0) continue
    const row = parseLine(line)
    if (query.status && String(row.status ?? '') !== String(query.status)) continue
    if (query.host && String(row.host ?? '') !== String(query.host)) continue
    if (query.path && !String(row.path ?? row.raw ?? '').includes(query.path)) continue
    if (query.since && typeof row.time === 'string' && row.time < query.since) continue
    if (query.until && typeof row.time === 'string' && row.time > query.until) continue
    matched.push(row)
  }
  const logs = matched.slice(-limit)
  return {
    total: matched.length,
    logs,
    truncated: matched.length > logs.length,
  }
}

/** @param {string} line */
function parseLine(line) {
  try {
    const parsed = JSON.parse(line)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...parsed, raw: line }
    }
  } catch {
    // Plain text log lines are still data.
  }
  return { raw: line }
}

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, Math.floor(number)))
}
