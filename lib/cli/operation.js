/**
 * What to do after an operation status comes back.
 *
 * `unknown` means the result is not known. The plugin must stop and tell the
 * administrator. It must not send apply again.
 *
 * @module dsh-connect-fast-https/lib/cli/operation
 */

/**
 * @param {string | null | undefined} status
 * @returns {'verify' | 'report' | 'poll' | 'stop'}
 */
export function actionAfterStatus(status) {
  if (status === 'succeeded') return 'verify'
  if (status === 'failed') return 'report'
  if (status === 'running') return 'poll'
  return 'stop'
}

/**
 * Apply is never repeated automatically. `unknown` is the case the plan
 * calls out: a dropped connection is not a license to try again.
 *
 * @param {string | null | undefined} status
 * @returns {boolean}
 */
export function shouldRetryApply(status) {
  void status
  return false
}
