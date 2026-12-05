'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createTelegramAlerts, validToken, validChatId, findingMessage } = require('../lib/telegram-alerts')

const TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi'

function fixture (saved = new Map()) {
  const calls = []
  const outcomes = []
  const logs = []
  const timers = []
  let time = Date.parse('2026-12-05T10:00:00.000Z')
  let token = TOKEN
  let chat = '-1001234567890'
  let enabled = true
  let response = async () => ({ status: 200, ok: true, json: async () => ({ ok: true }) })
  const service = createTelegramAlerts({
    settingsManager: { getSetting: async name => name === 'review-telegram-enabled' ? enabled
      : name.endsWith('bot-token') ? token : chat },
    storageManager: {
      getData: async key => saved.has(key) ? structuredClone(saved.get(key)) : undefined,
      storeData: async (key, value) => saved.set(key, structuredClone(value))
    },
    logger: { info: (message, fields) => logs.push({ message, fields }),
      error: (message, fields) => logs.push({ message, fields }) },
    webserverUrl: () => 'https://peertube.example.org',
    fetchImpl: async (url, options) => { calls.push({ url, options }); return response() },
    timers: {
      setTimeout (fn, delay) {
        const timer = { fn, delay, unref () {} }
        timers.push(timer)
        return timer
      },
      clearTimeout (timer) { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1) }
    },
    clock: () => new Date(time)
  })
  service.setCallbacks(async () => true, async (item, outcome) => { outcomes.push({ item, outcome }) })
  return {
    service, saved, calls, outcomes, logs, timers,
    setToken: value => { token = value }, setChat: value => { chat = value },
    setEnabled: value => { enabled = value },
    setResponse: value => { response = value },
    advance: milliseconds => { time += milliseconds },
    async fire () {
      const timer = timers.shift()
      assert.ok(timer, 'a queue timer was scheduled')
      timer.fn()
      await new Promise(resolve => setImmediate(resolve))
    }
  }
}

const finding = Object.freeze({ kind: 'channel', id: 8, field: 'support',
  digest: 'a'.repeat(64), signalTypes: [ 'link', 'email' ] })

test('Telegram settings accept only a token and numeric private chat ID', () => {
  assert.equal(validToken(TOKEN), true)
  assert.equal(validToken(''), false)
  assert.equal(validChatId('-1001234567890'), true)
  assert.equal(validChatId('@publicchannel'), false)
})

test('queued Telegram alert survives storage and sends only bounded finding metadata', async () => {
  const f = fixture()
  await f.service.start()
  const config = await f.service.transport.destination()
  assert.equal(await f.service.transport.send(finding, config), 'queued')
  const serialized = JSON.stringify([...f.saved])
  assert.ok(!serialized.includes(TOKEN))
  assert.ok(!serialized.includes('-1001234567890'))
  assert.ok(!serialized.includes('https://peertube.example.org'))
  assert.equal((await f.service.status()).queued, 1)

  await f.fire()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`)
  assert.equal(f.calls[0].options.redirect, 'error')
  const body = JSON.parse(f.calls[0].options.body)
  assert.equal(body.chat_id, '-1001234567890')
  assert.deepEqual(body.link_preview_options, { is_disabled: true })
  assert.equal(body.text, findingMessage(finding))
  assert.ok(body.reply_markup.inline_keyboard[0][0].url.endsWith(`field=support&digest=${finding.digest}`))
  assert.ok(!body.text.includes('https://'))
  f.advance(3200)
  await f.fire()
  assert.equal((await f.service.status()).queued, 0)
  assert.deepEqual(f.outcomes.map(entry => entry.outcome), [ 'accepted' ])
  assert.ok(!JSON.stringify(f.logs).includes(TOKEN))
  f.service.stop()
})

test('429 waits before retry; uncertain network outcome is never resent', async () => {
  const f = fixture()
  f.setResponse(async () => ({ status: 429, ok: false,
    json: async () => ({ ok: false, parameters: { retry_after: 12 } }) }))
  await f.service.start()
  await f.service.transport.send(finding, await f.service.transport.destination())
  await f.fire()
  assert.equal(f.calls.length, 1)
  assert.equal(f.timers[0].delay, 12000)

  f.advance(12000)
  f.setResponse(async () => { throw new Error('URL and token must not be logged') })
  await f.fire()
  assert.equal(f.calls.length, 2)
  f.advance(3200)
  await f.fire()
  assert.deepEqual(f.outcomes.map(entry => entry.outcome), [ 'unknown' ])
  assert.equal((await f.service.status()).queued, 0)
  assert.ok(!JSON.stringify(f.logs).includes(TOKEN))
  assert.ok(!JSON.stringify(f.logs).includes('URL and token'))
  f.service.stop()
})

test('changed destination discards old queued alerts instead of retargeting them', async () => {
  const f = fixture()
  await f.service.start()
  await f.service.transport.send(finding, await f.service.transport.destination())
  f.setChat('-1009876543210')
  await f.fire()
  await f.fire()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.service.status()).discarded, 1)
  assert.deepEqual(f.outcomes.map(entry => entry.outcome), [ 'skipped' ])
  f.service.stop()
})

test('destination change clears a rate-limited queue without waiting for the old delay', async () => {
  const f = fixture()
  f.setResponse(async () => ({ status: 429, ok: false,
    json: async () => ({ ok: false, parameters: { retry_after: 3600 } }) }))
  await f.service.start()
  const config = await f.service.transport.destination()
  await f.service.transport.send(finding, config)
  await f.service.transport.send({ ...finding, id: 9 }, config)
  await f.fire()
  assert.equal(f.timers[0].delay, 3600000)
  f.setChat('-1009876543210')
  f.service.poke()
  for (let i = 0; i < 4; i++) await f.fire()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.service.status()).queued, 0)
  assert.equal((await f.service.status()).discarded, 2)
  f.service.stop()
})

test('test alert uses configured chat, is throttled and contains no profile finding', async () => {
  const f = fixture()
  const first = await f.service.sendTest()
  assert.equal(first.statusCode, 200)
  assert.equal(f.calls.length, 1)
  assert.equal(JSON.parse(f.calls[0].options.body).reply_markup, undefined)
  assert.equal((await f.service.sendTest()).statusCode, 429)
  assert.equal(f.calls.length, 1)
  f.setToken('invalid')
  assert.equal((await f.service.sendTest()).statusCode, 400)
  assert.ok(!JSON.stringify(f.saved.get('monitor-health:test-telegram')).includes(TOKEN))
  f.service.stop()
})

test('test alert waits for an active queue without consuming its cooldown', async () => {
  const f = fixture()
  await f.service.start()
  await f.service.transport.send(finding, await f.service.transport.destination())
  assert.equal((await f.service.sendTest()).statusCode, 409)
  assert.equal(f.saved.has('monitor-health:test-telegram'), false)
  assert.equal(f.calls.length, 0)
  f.service.stop()
})

test('turning Telegram off blocks new findings and tests despite saved credentials', async () => {
  const f = fixture()
  f.setEnabled(false)
  assert.equal((await f.service.status()).enabled, false)
  assert.equal((await f.service.status()).configured, false)
  assert.equal(await f.service.transport.destination(), null)
  assert.equal((await f.service.sendTest()).statusCode, 400)
  assert.equal(f.calls.length, 0)
  f.service.stop()
})

test('queue capacity pauses new findings and persisted work resumes after restart', async () => {
  const f = fixture()
  await f.service.start()
  const config = await f.service.transport.destination()
  for (let id = 1; id <= 128; id++) {
    await f.service.transport.send({ ...finding, id }, config)
  }
  await assert.rejects(f.service.transport.send({ ...finding, id: 129 }, config),
    { message: 'TelegramQueueFull' })
  assert.equal((await f.service.status()).queued, 128)
  f.service.stop()

  const restarted = fixture(f.saved)
  await restarted.service.start()
  await restarted.fire()
  assert.equal(restarted.calls.length, 1)
  restarted.service.stop()
})
