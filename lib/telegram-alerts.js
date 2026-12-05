'use strict'

const { createHash } = require('node:crypto')
const { deliveryEnabled } = require('./alert-settings')

const QUEUE_KEY = 'telegram-alert-queue-v1'
const TEST_KEY = 'monitor-health:test-telegram'
const MAX_QUEUE = 128
const SEND_SPACING_MS = 3200
const TEST_COOLDOWN_MS = 5 * 60 * 1000
const SIGNAL_LABELS = { link: 'HTTP(S) link', domain: 'bare domain', email: 'email address', phone: 'phone number' }

function findingMessage (finding) {
  return `${finding.kind === 'account' ? 'Account' : 'Channel'} #${finding.id} has ${finding.field === 'support' ? 'Support text' : 'a description'} needing review: ` +
    finding.signalTypes.map(signal => SIGNAL_LABELS[signal]).join(', ') + '. Review the current text before taking action.'
}

function validToken (value) {
  return typeof value === 'string' && value.length <= 128 && /^\d+:[A-Za-z0-9_-]{20,}$/.test(value)
}

function validChatId (value) {
  return typeof value === 'string' && /^-?[1-9]\d{0,15}$/.test(value)
}

function safeQueue (value) {
  if (!value) return { items: [], nextSendAt: null, lastAcceptedAt: null, lastErrorAt: null, lastErrorCode: null, discarded: 0 }
  if (!Array.isArray(value.items) || value.items.length > MAX_QUEUE) throw new Error('InvalidTelegramQueue')
  return { ...value, items: value.items.map(item => ({ ...item })) }
}

function itemKey (finding, fingerprint) {
  return `${finding.kind}:${finding.id}:${finding.field}:${finding.digest}:${fingerprint}`
}

function reviewUrl (webserverUrl, finding) {
  const { kind, id, field, digest } = finding
  return `${webserverUrl}/my-account/p/profile-link-review?kind=${kind}&id=${id}${field === 'support' ? '&field=support' : ''}&digest=${digest}`
}

function createTelegramAlerts ({ settingsManager, storageManager, logger, webserverUrl, fetchImpl = globalThis.fetch,
  timers = globalThis, clock = () => new Date(), apiBase = 'https://api.telegram.org' }) {
  let serial = Promise.resolve()
  let timer
  let running = false
  let stopped = false
  let testInFlight = false
  let canSendFinding = async () => false
  let onOutcome = async () => {}

  function now () { return clock().getTime() }
  function timestamp () { return clock().toISOString() }
  function errorName (error) {
    return typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)
      ? error.name : 'Error'
  }
  function locked (work) {
    const result = serial.then(work)
    serial = result.catch(() => {})
    return result
  }
  function readQueue () { return locked(async () => safeQueue(await storageManager.getData(QUEUE_KEY))) }
  function changeQueue (change) {
    return locked(async () => {
      const queue = safeQueue(await storageManager.getData(QUEUE_KEY))
      const result = change(queue)
      await storageManager.storeData(QUEUE_KEY, queue)
      return result
    })
  }

  async function configuration () {
    const [ telegramSwitch, rawToken, rawChat ] = await Promise.all([
      settingsManager.getSetting('review-telegram-enabled'),
      settingsManager.getSetting('review-telegram-bot-token'),
      settingsManager.getSetting('review-telegram-chat-id')
    ])
    const token = typeof rawToken === 'string' ? rawToken.trim() : ''
    const chatId = typeof rawChat === 'string' ? rawChat.trim() : ''
    const enabled = deliveryEnabled(telegramSwitch)
    const configured = enabled && validToken(token) && validChatId(chatId)
    return {
      enabled, configured, invalid: enabled && Boolean(token || chatId) && !configured,
      ...(configured ? {
        token, chatId,
        fingerprint: createHash('sha256').update(`${token}\0${chatId}`).digest('hex')
      } : {})
    }
  }

  async function sendMessage (config, text, finding) {
    const body = {
      chat_id: config.chatId,
      text,
      link_preview_options: { is_disabled: true },
      protect_content: true
    }
    if (finding) body.reply_markup = { inline_keyboard: [ [ {
      text: 'Review in PeerTube', url: reviewUrl(webserverUrl(), finding)
    } ] ] }
    let response
    try {
      response = await fetchImpl(`${apiBase}/bot${config.token}/sendMessage`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
    } catch {
      return { outcome: 'unknown', code: 'Network' }
    }
    const data = await response.json().catch(() => null)
    if (response.status === 429) {
      const seconds = Number(data?.parameters?.retry_after)
      return { outcome: 'retry', code: 'HTTP429', retryAfterMs:
        Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : 30000 }
    }
    if (response.ok && data?.ok === true) return { outcome: 'accepted' }
    if ([ 400, 401, 403, 404 ].includes(response.status)) return { outcome: 'rejected', code: `HTTP${response.status}` }
    return { outcome: 'unknown', code: `HTTP${response.status}` }
  }

  function schedule (delay = 0) {
    if (stopped || timer) return
    timer = timers.setTimeout(() => {
      timer = undefined
      void pump()
    }, Math.max(0, delay))
    timer.unref?.()
  }

  async function setOutcome (key, outcome, code) {
    await changeQueue(queue => {
      const item = queue.items.find(entry => entry.key === key)
      if (!item) return
      item.outcome = outcome
      if (outcome === 'accepted') queue.lastAcceptedAt = timestamp()
      if (outcome === 'skipped') queue.discarded = (queue.discarded || 0) + 1
      if (outcome === 'unknown' || outcome === 'rejected') {
        queue.lastErrorAt = timestamp()
        queue.lastErrorCode = code || 'Error'
      }
      if (outcome !== 'skipped') queue.nextSendAt = new Date(now() + SEND_SPACING_MS).toISOString()
    })
  }

  async function finalize (item) {
    await onOutcome(item, item.outcome)
    await changeQueue(queue => { queue.items = queue.items.filter(entry => entry.key !== item.key) })
  }

  async function pump () {
    if (running || stopped) return
    running = true
    let forceNext = false
    try {
      const queue = await readQueue()
      const item = queue.items[0]
      if (!item) return
      if (item.outcome) {
        await finalize(item)
        forceNext = item.outcome === 'skipped'
        return
      }
      const config = await configuration()
      if (!config.configured || config.fingerprint !== item.fingerprint) {
        await setOutcome(item.key, 'skipped')
        forceNext = true
        return
      }
      if (!await canSendFinding(item)) {
        await setOutcome(item.key, 'skipped')
        forceNext = true
        return
      }
      const currentConfig = await configuration()
      if (!currentConfig.configured || currentConfig.fingerprint !== item.fingerprint) {
        await setOutcome(item.key, 'skipped')
        forceNext = true
        return
      }
      const waitMs = Date.parse(queue.nextSendAt) - now()
      if (Number.isFinite(waitMs) && waitMs > 0) {
        schedule(waitMs)
        return
      }
      const result = await sendMessage(config, findingMessage(item), item)
      if (result.outcome === 'retry') {
        await changeQueue(current => {
          current.nextSendAt = new Date(now() + result.retryAfterMs).toISOString()
          current.lastErrorAt = timestamp()
          current.lastErrorCode = result.code
        })
        return
      }
      await setOutcome(item.key, result.outcome, result.code)
    } catch (error) {
      logger.error('Cannot process Telegram alert queue', { errorName: errorName(error) })
      schedule(30000)
    } finally {
      running = false
      if (!stopped && !timer) {
        try {
          const queue = await readQueue()
          if (queue.items.length) {
            const delay = Math.max(0, Date.parse(queue.nextSendAt) - now())
            schedule(forceNext ? 0 : Number.isFinite(delay) ? delay : 0)
          }
        } catch (error) {
          logger.error('Cannot read Telegram alert queue', { errorName: errorName(error) })
          schedule(30000)
        }
      }
    }
  }

  async function enqueue (finding, config) {
    const key = itemKey(finding, config.fingerprint)
    await changeQueue(queue => {
      if (queue.items.some(item => item.key === key)) return
      if (queue.items.length >= MAX_QUEUE) throw new Error('TelegramQueueFull')
      queue.items.push({
        key, kind: finding.kind, id: finding.id, field: finding.field,
        digest: finding.digest, signalTypes: finding.signalTypes, fingerprint: config.fingerprint
      })
    })
    schedule()
    return 'queued'
  }

  async function sendTest () {
    if (testInFlight) return { statusCode: 429, error: 'A test Telegram alert is already in progress.' }
    testInFlight = true
    try {
      const config = await configuration()
      if (!config.configured) return { statusCode: 400, error: 'Turn on Telegram alerts and set a valid bot token and numeric chat ID in plugin settings first.' }
      const queue = await readQueue()
      if (queue.items.length || Date.parse(queue.nextSendAt) > now()) {
        return { statusCode: 409, error: 'Telegram alerts are still being sent. Try the test after the queue is empty.' }
      }
      const previous = await storageManager.getData(TEST_KEY)
      const next = Date.parse(previous?.attemptedAt) + TEST_COOLDOWN_MS
      if (Number.isFinite(next) && next > now()) {
        return { statusCode: 429, error: 'A test Telegram alert was requested recently.', retryAt: new Date(next).toISOString() }
      }
      const attemptedAt = timestamp()
      await storageManager.storeData(TEST_KEY, { attemptedAt, acceptedAt: previous?.acceptedAt || null })
      const result = await sendMessage(config, 'PeerTube Profile Link Review test alert. No profile finding is reported.')
      if (result.outcome !== 'accepted') {
        logger.error('Telegram test alert not confirmed', { outcome: result.outcome, code: result.code })
        return { statusCode: 503, error: result.outcome === 'unknown'
          ? 'Telegram did not confirm the test alert. Check the chat before trying again.'
          : 'Telegram rejected the test alert. Check the bot token, chat ID, and bot access.' }
      }
      const acceptedAt = timestamp()
      await storageManager.storeData(TEST_KEY, { attemptedAt, acceptedAt })
      logger.info('Telegram test alert accepted')
      return { statusCode: 200, acceptedAt, retryAt: new Date(now() + TEST_COOLDOWN_MS).toISOString() }
    } finally {
      testInFlight = false
    }
  }

  async function status () {
    const [ config, queue, test ] = await Promise.all([
      configuration(), readQueue(), storageManager.getData(TEST_KEY)
    ])
    const next = Date.parse(test?.attemptedAt) + TEST_COOLDOWN_MS
    return {
      enabled: config.enabled, configured: config.configured, invalid: config.invalid, queued: queue.items.length,
      nextAttemptAt: queue.items.length ? queue.nextSendAt || null : null,
      lastAcceptedAt: queue.lastAcceptedAt || null,
      lastErrorAt: queue.lastErrorAt || null, lastErrorCode: queue.lastErrorCode || null,
      discarded: queue.discarded || 0,
      lastTestAcceptedAt: test?.acceptedAt || null,
      nextTestAllowedAt: Number.isFinite(next) && next > now() ? new Date(next).toISOString() : null
    }
  }

  async function forgetSubject (kind, id) {
    await changeQueue(queue => { queue.items = queue.items.filter(item => item.kind !== kind || item.id !== id) })
  }

  function stop () {
    stopped = true
    if (timer) timers.clearTimeout(timer)
    timer = undefined
  }

  return {
    transport: { name: 'telegram', destination: async () => {
      const config = await configuration()
      return config.configured ? config : null
    }, send: enqueue },
    start: async () => { await readQueue(); schedule() },
    poke: () => {
      if (timer) timers.clearTimeout(timer)
      timer = undefined
      schedule()
    }, setCallbacks: (canSend, complete) => { canSendFinding = canSend; onOutcome = complete },
    forgetSubject, stop, status, sendTest
  }
}

module.exports = { createTelegramAlerts, validToken, validChatId, findingMessage }
