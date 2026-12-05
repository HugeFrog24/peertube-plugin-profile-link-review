'use strict'

const { reportKey, reviewKey, validReference } = require('./reviews')

const SETTLE_MS = 2000
const MAX_CHECKS = 3

function createDeletionCleanup ({ database, storageManager, logger, onDeleted = async () => {}, timers = globalThis }) {
  const pending = new Map()

  function schedule (kind, id) {
    if (!validReference(kind, id)) return false
    const subject = `${kind}:${id}`
    if (pending.has(subject)) return true

    async function check (attempt) {
      pending.delete(subject)
      try {
        // Channel hooks fire inside PeerTube's deletion transaction. Wait for its
        // outcome so a rolled-back deletion cannot discard a review decision.
        const table = kind === 'account' ? 'account' : 'videoChannel'
        const rows = await database.query(`SELECT 1 FROM "${table}" WHERE "id" = $id`, {
          type: 'SELECT', bind: { id }
        })
        if (rows.length === 0) {
          await onDeleted(kind, id)
          await storageManager.deleteData(reviewKey(kind, id))
          await storageManager.deleteData(reportKey(kind, id))
          await storageManager.deleteData(`monitor-seen:${kind}:${id}`)
          if (kind === 'channel') {
            await storageManager.deleteData(reviewKey(kind, id, 'support'))
            await storageManager.deleteData(reportKey(kind, id, 'support'))
            await storageManager.deleteData(`monitor-seen:channel-support:${id}`)
          }
          logger.info('Deleted profile review records removed', { kind, id })
          return
        }
        if (attempt < MAX_CHECKS) queue(attempt + 1)
      } catch (error) {
        if (attempt < MAX_CHECKS) queue(attempt + 1)
        else logger.error('Cannot clear deleted profile review records', {
          kind, id, errorName: typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)
            ? error.name : 'Error'
        })
      }
    }

    function queue (attempt) {
      const timer = timers.setTimeout(() => check(attempt), SETTLE_MS)
      timer.unref?.()
      pending.set(subject, timer)
    }

    queue(1)
    return true
  }

  function stop () {
    for (const timer of pending.values()) timers.clearTimeout(timer)
    pending.clear()
  }

  return { schedule, stop }
}

module.exports = { createDeletionCleanup }
