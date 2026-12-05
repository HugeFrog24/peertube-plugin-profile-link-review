'use strict'

const { deliveryEnabled } = require('./alert-settings')

const { descriptionDigest, isDigest, reviewKey, reviewState } = require('./reviews')
const { descriptionSignals } = require('./signals')
const { createFinding, deliveryRecord } = require('./finding-delivery')

const PAGE_SIZE = 100
const MAX_PAGES_PER_RUN = 10
const CURSOR_OVERLAP_MS = 5 * 60 * 1000
const CHANNEL_SETTLE_MS = 2000
const MAX_CHANNEL_SETTLE_CHECKS = 3
const MAX_CHANNEL_DIGESTS = 8
const MAX_PENDING_CHANNELS = 1000
const INTERVALS = new Set([ 0, 5, 15, 60 ])
const SWEEP_HEALTH_KEY = 'monitor-health:sweep'
const ERROR_HEALTH_KEY = 'monitor-health:error'
const EMAIL_HEALTH_KEY = 'monitor-health:email'
const TEST_EMAIL_HEALTH_KEY = 'monitor-health:test-email'
const TEST_EMAIL_COOLDOWN_MS = 5 * 60 * 1000

const ACCOUNT_SQL = 'SELECT a."id", a."description", a."updatedAt"::text AS "updatedAt" FROM "account" a ' +
  'JOIN "user" u ON u."id" = a."userId" ' +
  'WHERE u."role" = 2 AND a."updatedAt" <= $upper ' +
  'AND (a."updatedAt" > $lastAt OR (a."updatedAt" = $lastAt AND a."id" > $lastId)) ' +
  'ORDER BY a."updatedAt", a."id" LIMIT 100'
const CHANNEL_SQL = 'SELECT c."id", c."description", c."support", c."updatedAt"::text AS "updatedAt" FROM "videoChannel" c ' +
  'JOIN "account" a ON a."id" = c."accountId" JOIN "user" u ON u."id" = a."userId" ' +
  'JOIN "actor" x ON x."videoChannelId" = c."id" ' +
  'WHERE u."role" = 2 AND x."serverId" IS NULL AND c."updatedAt" <= $upper ' +
  'AND (c."updatedAt" > $lastAt OR (c."updatedAt" = $lastAt AND c."id" > $lastId)) ' +
  'ORDER BY c."updatedAt", c."id" LIMIT 100'
const CHANNEL_BY_ID_SQL = 'SELECT c."id", c."description", c."support" FROM "videoChannel" c ' +
  'JOIN "account" a ON a."id" = c."accountId" JOIN "user" u ON u."id" = a."userId" ' +
  'JOIN "actor" x ON x."videoChannelId" = c."id" ' +
  'WHERE c."id" = $id AND u."role" = 2 AND x."serverId" IS NULL'
const ACCOUNT_BY_ID_SQL = 'SELECT a."id", a."description" FROM "account" a ' +
  'JOIN "user" u ON u."id" = a."userId" JOIN "actor" x ON x."accountId" = a."id" ' +
  'WHERE a."id" = $id AND u."role" = 2 AND x."serverId" IS NULL'

function intervalMinutes (value) {
  if (value === undefined || value === null || value === '') return 0
  const parsed = Number(value)
  return INTERVALS.has(parsed) ? parsed : 0
}

function validAlertEmail (value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

function validTimestamp (value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

function cursorKey (kind) { return `monitor-cursor:${kind}` }
function seenKey (kind, id, field = 'description') {
  return `monitor-seen:${kind}${field === 'support' ? '-support' : ''}:${id}`
}

function reviewText (row, field) { return field === 'support' ? row.support : row.description }

function createMonitor ({ peertubeHelpers, settingsManager, storageManager, alertTransports = [], timers = globalThis, clock = () => new Date() }) {
  const { database, email, config, logger } = peertubeHelpers
  let interval = 0
  let intervalTimer
  let running = false
  let stopped = false
  let started = false
  let testEmailInFlight = false
  let workGeneration = 0
  let configureRequest = 0
  const channelChecks = new Map()
  let channelCapacityLogged = false
  const observations = new Map()
  const deletedDuringSweep = new Set()
  let cursorWrites = Promise.resolve()

  function timestamp () { return clock().toISOString() }
  function active (generation) { return !stopped && interval > 0 && generation === workGeneration }

  function errorName (error) {
    return typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)
      ? error.name : 'Error'
  }

  async function recordError (error) {
    try {
      await storageManager.storeData(ERROR_HEALTH_KEY, { at: timestamp(), name: errorName(error) })
    } catch (statusError) {
      logger.error('Cannot record profile monitor error', { errorName: errorName(statusError) })
    }
  }

  async function databaseNow () {
    const rows = await database.query('SELECT CURRENT_TIMESTAMP AS "now"', { type: 'SELECT' })
    const timestamp = new Date(rows[0]?.now).toISOString()
    return timestamp
  }

  function serializeCursorWrite (write) {
    const current = cursorWrites.then(write)
    cursorWrites = current.catch(() => {})
    return current
  }

  async function resetCursors () {
    await serializeCursorWrite(async () => {
      const activatedAt = await databaseNow()
      for (const kind of [ 'account', 'channel' ]) {
        await storageManager.storeData(cursorKey(kind), { activatedAt, lastAt: activatedAt, lastId: 0 })
      }
    })
    logger.info('Profile review monitor baseline established')
  }

  async function ensureBaseline () {
    const account = await storageManager.getData(cursorKey('account'))
    const channel = await storageManager.getData(cursorKey('channel'))
    if (account && channel) return
    await resetCursors()
  }

  async function alertAddress () {
    const [ enabled, configured ] = await Promise.all([
      settingsManager.getSetting('review-email-enabled'),
      settingsManager.getSetting('review-alert-email')
    ])
    if (!deliveryEnabled(enabled)) return null
    if (!configured) return null
    if (validAlertEmail(configured)) return configured
    return null
  }

  const transports = [ {
    name: 'email',
    destination: alertAddress,
    async send (finding, address) {
      const { kind, id, field, digest, signalTypes } = finding
      const signalNames = signalTypes.map(signal => ({
        link: 'HTTP(S) link', domain: 'bare domain', email: 'email address', phone: 'phone number'
      })[signal]).join(', ')
      await email.createJob({
        to: { email: address },
        subject: field === 'support' ? 'PeerTube channel Support text needs review' : 'PeerTube profile description needs review',
        text: `${kind === 'account' ? 'Account' : 'Channel'} #${id} has ${field === 'support' ? 'Support text' : 'a description'} with: ${signalNames}. Review it before taking action.`,
        action: {
          url: `${config.getWebserverUrl()}/my-account/p/profile-link-review?kind=${kind}&id=${id}${field === 'support' ? '&field=support' : ''}&digest=${digest}`,
          text: field === 'support' ? 'Review this Support text' : 'Review this description'
        }
      })
      try {
        await storageManager.storeData(EMAIL_HEALTH_KEY, { queuedAt: timestamp() })
      } catch (error) {
        logger.error('Cannot record profile alert queue time', { errorName: errorName(error) })
      }
    }
  }, ...alertTransports ]
  const transportNames = transports.map(transport => transport.name)
  if (new Set(transportNames).size !== transportNames.length ||
      transports.some(transport => !/^[a-z][a-z0-9-]*$/.test(transport.name) ||
        typeof transport.destination !== 'function' || typeof transport.send !== 'function')) {
    throw new Error('Invalid alert transport')
  }

  async function sendTestEmail () {
    if (testEmailInFlight) return { statusCode: 429, error: 'A test email is already being queued.' }
    testEmailInFlight = true
    try {
      const address = await alertAddress()
      if (!address) return { statusCode: 400, error: 'Turn on email alerts and set a valid address in plugin settings first.' }

      const previous = await storageManager.getData(TEST_EMAIL_HEALTH_KEY)
      const now = clock().getTime()
      const nextAllowed = Date.parse(previous?.attemptedAt) + TEST_EMAIL_COOLDOWN_MS
      if (Number.isFinite(nextAllowed) && nextAllowed > now) {
        return { statusCode: 429, error: 'A test email was requested recently.', retryAt: new Date(nextAllowed).toISOString() }
      }

      const attemptedAt = new Date(now).toISOString()
      const retryAt = new Date(now + TEST_EMAIL_COOLDOWN_MS).toISOString()
      await storageManager.storeData(TEST_EMAIL_HEALTH_KEY, {
        attemptedAt, queuedAt: validTimestamp(previous?.queuedAt)
      })

      try {
        await email.createJob({
          to: { email: address },
          subject: 'PeerTube Profile Link Review test email',
          text: 'This is a test email for PeerTube Profile Link Review. It does not report a profile finding. ' +
            'Receiving it confirms that PeerTube delivered a message to this address.'
        })
      } catch (error) {
        logger.error('Cannot queue profile review test email', { errorName: errorName(error) })
        return { statusCode: 503, error: 'PeerTube could not queue the test email. Check its mail logs.', retryAt }
      }

      const queuedAt = timestamp()
      try {
        await storageManager.storeData(TEST_EMAIL_HEALTH_KEY, { attemptedAt, queuedAt })
      } catch (error) {
        logger.error('Cannot record profile test email queue time', { errorName: errorName(error) })
        return { statusCode: 200, queuedAt, retryAt, trackingUnavailable: true }
      }
      logger.info('Profile review test email job queued')
      return { statusCode: 200, queuedAt, retryAt }
    } finally {
      testEmailInFlight = false
    }
  }

  async function currentPendingFinding (finding) {
    if (!active(workGeneration) || deletedDuringSweep.has(`${finding.kind}:${finding.id}`)) return false
    const current = await database.query(finding.kind === 'account' ? ACCOUNT_BY_ID_SQL : CHANNEL_BY_ID_SQL, {
      type: 'SELECT', bind: { id: finding.id }
    })
    if (!active(workGeneration) || current.length !== 1 ||
        descriptionDigest(reviewText(current[0], finding.field)) !== finding.digest) return false
    const decision = await storageManager.getData(reviewKey(finding.kind, finding.id, finding.field))
    return active(workGeneration) && reviewState(decision, finding.digest) === 'pending'
  }

  async function deliverFinding (finding, previous, generation) {
    const { kind, id, field, digest, signalTypes } = finding
    const key = seenKey(kind, id, field)
    const record = deliveryRecord(previous, finding, transportNames)
    if (!record) return
    const decision = await storageManager.getData(reviewKey(kind, id, field))
    if (!active(generation)) return
    const state = reviewState(decision, digest)
    const destinations = new Map()
    let deliveryError
    for (const transport of transports) {
      if (record.deliveries[transport.name] !== 'pending') continue
      if (state !== 'pending') {
        record.deliveries[transport.name] = 'skipped'
        continue
      }
      try {
        const destination = await transport.destination(finding)
        if (!active(generation)) return
        if (destination) destinations.set(transport.name, destination)
        else record.deliveries[transport.name] = 'skipped'
      } catch (error) {
        deliveryError ||= error
      }
    }
    if (!active(generation)) return
    let emailQueued = false
    let stored = false
    for (const transport of transports) {
      const destination = destinations.get(transport.name)
      if (!active(generation)) break
      if (!destination) continue
      // Re-read before each outbound delivery, including a later transport.
      // The sweep's row, owner role, or review decision may have changed.
      const current = await database.query(kind === 'account' ? ACCOUNT_BY_ID_SQL : CHANNEL_BY_ID_SQL, {
        type: 'SELECT', bind: { id }
      })
      if (!active(generation)) break
      if (current.length !== 1 || descriptionDigest(reviewText(current[0], field)) !== digest) {
        logger.info('Profile review alert skipped after finding became stale', { kind, id, field })
        return
      }
      const latestDecision = await storageManager.getData(reviewKey(kind, id, field))
      if (!active(generation)) break
      if (reviewState(latestDecision, digest) !== 'pending') {
        record.deliveries[transport.name] = 'skipped'
        continue
      }
      try {
        const outcome = await transport.send(finding, destination)
        record.deliveries[transport.name] = [ 'unknown', 'queued' ].includes(outcome) ? outcome : 'accepted'
      } catch (error) {
        deliveryError ||= error
        continue
      }
      // Save each outcome before trying another transport. A later failure
      // must not cause an already accepted email to be queued again.
      await storageManager.storeData(key, record)
      stored = true
      if (transport.name === 'email') emailQueued = record.deliveries.email === 'accepted'
      if (record.deliveries[transport.name] === 'unknown') {
        logger.error('Profile alert outcome unknown', { kind, id, field, transport: transport.name })
      }
    }
    if (!stored && active(generation) && !deliveryError) {
      await storageManager.storeData(key, record)
      stored = true
    }
    if (stored) logger.info('Profile text review signal observed', {
      kind, id, field, signalTypes, emailQueued, deliveries: record.deliveries
    })
    if (deliveryError) throw deliveryError
  }

  async function observeDescriptionUnlocked (kind, id, field, description, expectedDigest, generation) {
    if (!active(generation) || !Number.isSafeInteger(id) || id < 1) return
    if (deletedDuringSweep.has(`${kind}:${id}`)) return
    const digest = descriptionDigest(description)
    if (expectedDigest && digest !== expectedDigest) return

    const key = seenKey(kind, id, field)
    const previous = await storageManager.getData(key)
    if (!active(generation)) return
    const signals = descriptionSignals(description)
    if (signals.length === 0) {
      if (previous) await storageManager.deleteData(key)
      return
    }
    await deliverFinding(createFinding(kind, id, field, description, signals), previous, generation)
  }

  async function serializeObservation (key, work) {
    const previous = observations.get(key) || Promise.resolve()
    const current = previous.catch(() => {}).then(work)
    observations.set(key, current)
    try { await current } finally { if (observations.get(key) === current) observations.delete(key) }
  }

  function observeDescription (kind, id, field, description, expectedDigest, generation = workGeneration) {
    return serializeObservation(`${kind}:${id}:${field}`,
      () => observeDescriptionUnlocked(kind, id, field, description, expectedDigest, generation))
  }

  function completeDelivery (finding, outcome) {
    const { kind, id, field, digest } = finding
    return serializeObservation(`${kind}:${id}:${field}`, async () => {
      const key = seenKey(kind, id, field)
      const previous = await storageManager.getData(key)
      if (previous?.digest !== digest || previous?.deliveries?.telegram !== 'queued') return
      await storageManager.storeData(key, {
        ...previous, deliveries: { ...previous.deliveries, telegram: outcome }
      })
    })
  }

  async function forgetDeletedSubject (kind, id) {
    const key = `${kind}:${id}`
    if (kind === 'channel') {
      const check = channelChecks.get(id)
      if (check?.timer) timers.clearTimeout(check.timer)
      channelChecks.delete(id)
    }
    // A sweep may already hold a page containing this now-deleted subject.
    if (running) deletedDuringSweep.add(key)
    // Cleanup removes the seen key only after an in-flight observation settles.
    const observationsForSubject = [ 'description', ...(kind === 'channel' ? [ 'support' ] : []) ]
      .map(field => observations.get(`${key}:${field}`)).filter(Boolean)
    await Promise.all(observationsForSubject.map(observation => observation.catch(() => {})))
  }

  async function scanKind (kind, upper, generation) {
    const key = cursorKey(kind)
    let cursor = await storageManager.getData(key)
    if (!active(generation)) return null
    if (!cursor || !Number.isFinite(Date.parse(cursor.activatedAt)) || !Number.isFinite(Date.parse(cursor.lastAt))) {
      await ensureBaseline()
      if (!active(generation)) return null
      cursor = await storageManager.getData(key)
    }
    const limitTime = cursor.upper || upper
    const sql = kind === 'account' ? ACCOUNT_SQL : CHANNEL_SQL
    let scanned = 0
    for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
      if (!active(generation)) return null
      const rows = await database.query(sql, {
        type: 'SELECT', bind: { upper: limitTime, lastAt: cursor.lastAt, lastId: cursor.lastId }
      })
      if (!active(generation)) return null
      for (const row of rows) {
        if (!active(generation)) return null
        for (const field of kind === 'channel' ? [ 'description', 'support' ] : [ 'description' ]) {
          await observeDescription(kind, row.id, field, reviewText(row, field), undefined, generation)
        }
      }
      scanned += rows.length
      if (!active(generation)) return null
      if (rows.length === 0 || rows.length < PAGE_SIZE) {
        const rewind = Math.max(Date.parse(cursor.activatedAt), Date.parse(limitTime) - CURSOR_OVERLAP_MS)
        const saved = await serializeCursorWrite(async () => {
          if (!active(generation)) return false
          await storageManager.storeData(key, {
            activatedAt: cursor.activatedAt, lastAt: new Date(rewind).toISOString(), lastId: 0
          })
          return true
        })
        if (!saved) return null
        return { scanned, more: false }
      }
      const last = rows[rows.length - 1]
      cursor = { ...cursor, upper: limitTime, lastAt: last.updatedAt, lastId: last.id }
      const saved = await serializeCursorWrite(async () => {
        if (!active(generation)) return false
        await storageManager.storeData(key, cursor)
        return true
      })
      if (!saved) return null
    }
    return { scanned, more: true }
  }

  async function sweep () {
    if (running || stopped || interval === 0) return
    running = true
    const generation = workGeneration
    try {
      const upper = await databaseNow()
      if (!active(generation)) return
      const accounts = await scanKind('account', upper, generation)
      if (!accounts || !active(generation)) return
      const channels = await scanKind('channel', upper, generation)
      if (!channels || !active(generation)) return
      try {
        await storageManager.storeData(SWEEP_HEALTH_KEY, {
          lastSuccessAt: timestamp(), accountsChecked: accounts.scanned, channelsChecked: channels.scanned,
          accountBacklog: accounts.more, channelBacklog: channels.more
        })
      } catch (error) {
        logger.error('Cannot record profile monitor check', { errorName: errorName(error) })
      }
      if (accounts.more || channels.more) {
        logger.info('Profile review monitor will resume a backlog', {
          accountCount: accounts.scanned, channelCount: channels.scanned,
          accountBacklog: accounts.more, channelBacklog: channels.more
        })
      }
    } catch (error) {
      if (active(generation)) {
        await recordError(error)
        logger.error('Profile review monitor sweep failed', { errorName: errorName(error) })
      }
    } finally {
      if (!active(generation)) {
        logger.info('Profile review monitor sweep stopped', {
          reason: stopped ? 'unregistered' : interval === 0 ? 'disabled' : 'reactivated'
        })
      }
      running = false
      deletedDuringSweep.clear()
    }
  }

  function scheduleSweep () {
    if (intervalTimer) timers.clearTimeout(intervalTimer)
    intervalTimer = undefined
    if (stopped || interval === 0) return
    const generation = workGeneration
    const timer = timers.setTimeout(async () => {
      if (intervalTimer !== timer || !active(generation)) return
      await sweep()
      if (intervalTimer === timer && active(generation)) scheduleSweep()
    }, interval * 60 * 1000)
    intervalTimer = timer
    intervalTimer.unref?.()
  }

  async function configure (settings) {
    if (stopped) return
    const request = ++configureRequest
    const next = intervalMinutes(settings['review-sweep-minutes'])
    if (next === 0) {
      if (interval !== 0) workGeneration++
      interval = 0
      started = true
      for (const check of channelChecks.values()) {
        if (check.timer) timers.clearTimeout(check.timer)
      }
      channelChecks.clear()
      channelCapacityLogged = false
      scheduleSweep()
      return
    }
    if (started && interval === 0) await resetCursors()
    else await ensureBaseline()
    if (stopped || request !== configureRequest) return
    interval = next
    started = true
    scheduleSweep()
  }

  async function start () {
    const configured = await settingsManager.getSetting('review-sweep-minutes')
    await configure({ 'review-sweep-minutes': configured })
  }

  function queueChannelCheck (check) {
    const timer = timers.setTimeout(async () => {
      if (channelChecks.get(check.id) !== check || check.timer !== timer || !active(check.generation)) return
      check.timer = undefined
      try {
        const rows = await database.query(CHANNEL_BY_ID_SQL, { type: 'SELECT', bind: { id: check.id } })
        if (channelChecks.get(check.id) !== check || !active(check.generation)) return
        check.attempts++
        if (rows.length === 1) {
          for (const field of [ 'description', 'support' ]) {
            const text = reviewText(rows[0], field)
            const digest = descriptionDigest(text)
            const digests = field === 'support' ? check.supportDigests : check.digests
            if (digests.delete(digest)) {
              await observeDescription('channel', check.id, field, text, digest, check.generation)
            }
          }
        }
        if (channelChecks.get(check.id) !== check || !active(check.generation)) return
        if ((check.digests.size === 0 && check.supportDigests.size === 0) || check.attempts >= MAX_CHANNEL_SETTLE_CHECKS) {
          channelChecks.delete(check.id)
        } else {
          queueChannelCheck(check)
        }
      } catch (error) {
        if (channelChecks.get(check.id) === check) channelChecks.delete(check.id)
        if (active(check.generation)) {
          await recordError(error)
          logger.error('Cannot process channel review signal', { id: check.id, errorName: errorName(error) })
        }
      }
    }, CHANNEL_SETTLE_MS)
    check.timer = timer
    timer.unref?.()
  }

  function scheduleChannelByDigest (id, expectedDigest, supportDigest) {
    if (!active(workGeneration) || !Number.isSafeInteger(id) || id < 1 ||
        !isDigest(expectedDigest) || (supportDigest !== undefined && !isDigest(supportDigest))) return false
    let check = channelChecks.get(id)
    if (!check) {
      if (channelChecks.size >= MAX_PENDING_CHANNELS) {
        if (!channelCapacityLogged) {
          logger.info('Channel review hook capacity reached; scheduled scan will catch later edits', {
            pendingChannels: channelChecks.size
          })
          channelCapacityLogged = true
        }
        return false
      }
      check = { id, generation: workGeneration, digests: new Set(), supportDigests: new Set(), attempts: 0, timer: undefined }
      channelChecks.set(id, check)
      queueChannelCheck(check)
    }
    for (const [ digests, digest ] of [ [ check.digests, expectedDigest ], [ check.supportDigests, supportDigest ] ]) {
      if (!digest || digests.has(digest)) continue
      if (digests.size >= MAX_CHANNEL_DIGESTS) digests.delete(digests.values().next().value)
      digests.add(digest)
      check.attempts = 0
    }
    if (channelChecks.size < MAX_PENDING_CHANNELS) channelCapacityLogged = false
    return true
  }

  function scheduleChannel (channel) {
    return scheduleChannelByDigest(channel?.id, descriptionDigest(channel?.description), descriptionDigest(channel?.support))
  }

  function stop () {
    stopped = true
    workGeneration++
    configureRequest++
    if (intervalTimer) timers.clearTimeout(intervalTimer)
    for (const check of channelChecks.values()) {
      if (check.timer) timers.clearTimeout(check.timer)
    }
    channelChecks.clear()
  }

  async function status () {
    const [ sweepHealth, errorHealth, emailHealth, testEmailHealth, emailSwitch, configuredEmail, accountCursor ] = await Promise.all([
      storageManager.getData(SWEEP_HEALTH_KEY),
      storageManager.getData(ERROR_HEALTH_KEY),
      storageManager.getData(EMAIL_HEALTH_KEY),
      storageManager.getData(TEST_EMAIL_HEALTH_KEY),
      settingsManager.getSetting('review-email-enabled'),
      settingsManager.getSetting('review-alert-email'),
      storageManager.getData(cursorKey('account'))
    ])
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
    const emailEnabled = deliveryEnabled(emailSwitch)
    const emailConfigured = emailEnabled && validAlertEmail(configuredEmail)
    const enabled = !stopped && interval > 0
    const activatedAt = validTimestamp(accountCursor?.activatedAt)
    const currentDate = value => {
      if (!value || !enabled || !activatedAt) return value
      return Date.parse(value) >= Date.parse(activatedAt) ? value : null
    }
    const lastSuccessAt = currentDate(validTimestamp(sweepHealth?.lastSuccessAt))
    const lastErrorAt = currentDate(validTimestamp(errorHealth?.at))
    const referenceAt = lastSuccessAt || activatedAt
    const testAttemptedAt = validTimestamp(testEmailHealth?.attemptedAt)
    const nextTestEmailAllowedAt = testAttemptedAt && Date.parse(testAttemptedAt) + TEST_EMAIL_COOLDOWN_MS > clock().getTime()
      ? new Date(Date.parse(testAttemptedAt) + TEST_EMAIL_COOLDOWN_MS).toISOString() : null
    return {
      enabled,
      intervalMinutes: interval,
      running,
      overdue: Boolean(enabled && referenceAt &&
        clock().getTime() > Date.parse(referenceAt) + 2 * interval * 60 * 1000),
      emailConfigured,
      emailEnabled,
      emailInvalid: emailEnabled && Boolean(configuredEmail) && !emailConfigured,
      lastSuccess: lastSuccessAt ? {
        at: lastSuccessAt,
        accountsChecked: count(sweepHealth.accountsChecked),
        channelsChecked: count(sweepHealth.channelsChecked),
        accountBacklog: sweepHealth.accountBacklog === true,
        channelBacklog: sweepHealth.channelBacklog === true
      } : null,
      lastError: lastErrorAt ? {
        at: lastErrorAt,
        name: errorName({ name: errorHealth.name })
      } : null,
      lastEmailJobQueuedAt: validTimestamp(emailHealth?.queuedAt),
      lastTestEmailJobQueuedAt: validTimestamp(testEmailHealth?.queuedAt),
      nextTestEmailAllowedAt
    }
  }

  return { start, configure, sweep, scheduleChannel, scheduleChannelByDigest, forgetDeletedSubject, stop, status,
    sendTestEmail, currentPendingFinding, completeDelivery }
}

module.exports = { createMonitor, intervalMinutes, validAlertEmail }
