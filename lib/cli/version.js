/**
 * Compare fast-https versions and decide whether mutations may be registered.
 *
 * Phase 1 keeps `phaseWrites` false, so write tools stay unregistered even
 * when the CLI is new enough. A CLI older than `minCliVersion` also blocks
 * writes, and read results carry a warning instead of failing closed.
 *
 * @module dsh-connect-fast-https/lib/cli/version
 */

/**
 * Compare dotted numeric versions. Missing parts count as zero.
 * Returns a negative number when `actual` is older than `minimum`.
 *
 * @param {string} actual
 * @param {string} minimum
 */
export function compareVersions(actual, minimum) {
  const left = parts(actual)
  const right = parts(minimum)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * @param {string | null | undefined} actual
 * @param {string | null | undefined} minimum Empty minimum means no floor.
 * @returns {string | null}
 */
export function versionWarning(actual, minimum) {
  const floor = String(minimum ?? '').trim()
  if (floor.length === 0) return null
  const found = String(actual ?? '').trim()
  if (found.length === 0) return `fast-https version was not reported; minimum is ${floor}`
  if (compareVersions(found, floor) < 0) return `fast-https CLI ${found} is older than the minimum ${floor}`
  return null
}

/**
 * Write tools register only when this returns true.
 * Phase 1 passes `phaseWrites: false`.
 *
 * @param {{ cliVersion?: string | null, minCliVersion?: string | null, phaseWrites: boolean }} input
 */
export function writesEnabled(input) {
  if (input.phaseWrites !== true) return false
  return versionWarning(input.cliVersion, input.minCliVersion) === null
}

/** @param {string} value */
function parts(value) {
  return String(value).split(/[^0-9]+/).filter((part) => part.length > 0).map((part) => Number(part))
}
