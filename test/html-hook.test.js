'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')
const { descriptionDigest, reviewKey } = require('../lib/reviews')

test('profile HTML hook blocks only selected signals or manual flags after activation', async t => {
  const previous = process.env.PEERTUBE_PROFILE_LINK_REVIEW_EXPERIMENTAL_HTML_HOOK
  process.env.PEERTUBE_PROFILE_LINK_REVIEW_EXPERIMENTAL_HTML_HOOK = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.PEERTUBE_PROFILE_LINK_REVIEW_EXPERIMENTAL_HTML_HOOK
    else process.env.PEERTUBE_PROFILE_LINK_REVIEW_EXPERIMENTAL_HTML_HOOK = previous
  })
  const hooks = new Map()
  const saved = new Map()
  const logs = []
  let mode = 'observe'
  let settingsChanged

  await register({
    registerHook: ({ target, handler }) => hooks.set(target, handler),
    registerSetting: () => {},
    settingsManager: {
      getSetting: async () => mode,
      onSettingsChange: callback => { settingsChanged = callback }
    },
    storageManager: {
      getData: async key => saved.get(key),
      storeData: async (key, value) => saved.set(key, value),
      deleteData: async key => saved.delete(key)
    },
    getRouter: () => ({ post: () => {} }),
    peertubeHelpers: {
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      logger: {
        info: (message, fields) => logs.push({ message, fields }),
        error: (message, fields) => logs.push({ message, fields })
      },
      database: { query: async (sql, { bind }) => {
        assert.match(sql, /"user"/)
        return [ { role: bind.id === 9 ? 0 : 2 } ]
      } }
    }
  })

  const filter = hooks.get('filter:html.client.actor.allowed.result')
  const account = {
    actorType: 'account', actorId: 7, isLocal: true,
    description: 'Ask for a quote at https://example.org/private?token=secret',
    updatedAt: '2100-01-01T00:00:00Z'
  }
  const channel = { ...account, actorType: 'channel', actorId: 8, description: 'Call us for a quote.' }

  assert.equal(await filter(true, account), true)
  assert.equal(saved.size, 0)
  assert.equal(await filter(true, { ...account, isLocal: false }), true)
  assert.equal(await filter(true, { ...account, description: '' }), true)
  assert.equal(await filter(false, account), false)

  mode = 'enforce'
  await settingsChanged({ 'profile-html-mode': mode })
  const activatedAt = saved.get('html-enforcement-activated-at')
  assert.ok(Number.isFinite(Date.parse(activatedAt)))
  await settingsChanged({ 'profile-html-mode': mode })
  assert.equal(saved.get('html-enforcement-activated-at'), activatedAt)

  assert.equal(await filter(true, { ...account, updatedAt: '2000-01-01T00:00:00Z' }), true)
  assert.equal(await filter(true, account), false)
  assert.equal(await filter(true, account), false)
  assert.equal(await filter(true, channel), true)
  assert.equal(await filter(true, { ...channel, description: 'Email sales@example.org' }), true)
  assert.equal(await filter(true, { ...channel, description: 'Call +1 211 555 1234' }), true)
  assert.equal(await filter(true, { ...channel, description: 'Visit djchrisrockefeller.com' }), true)
  assert.equal(await filter(true, { ...account, actorId: 9 }), true)
  assert.equal(logs.filter(log => log.message === 'Pending profile HTML returned 404').length, 1)

  saved.set(reviewKey('channel', 8), { status: 'flagged', digest: descriptionDigest(channel.description) })
  assert.equal(await filter(true, { ...channel, updatedAt: '2000-01-01T00:00:00Z' }), false)
  assert.equal(await filter(true, { ...channel, description: 'Edited ordinary prose.' }), true)

  saved.set(reviewKey('account', 7), { digest: descriptionDigest(account.description), approvedAt: '2026-01-01T00:00:00Z' })
  assert.equal(await filter(true, account), true)
  assert.equal(await filter(true, { ...account, description: 'Edited description' }), true)

  mode = 'enforce-contact'
  await settingsChanged({ 'profile-html-mode': mode })
  assert.equal(saved.get('html-enforcement-activated-at'), activatedAt)
  assert.equal(await filter(true, { ...channel, description: 'Email sales@example.org' }), false)
  assert.equal(await filter(true, { ...channel, description: 'Call +1 211 555 1234' }), false)
  assert.equal(await filter(true, { ...channel, description: 'Visit djchrisrockefeller.com' }), true)
  assert.equal(await filter(true, { ...channel, description: 'Updated 2026-12-03' }), true)

  mode = 'observe'
  await settingsChanged({ 'profile-html-mode': mode })
  assert.equal(saved.has('html-enforcement-activated-at'), false)
  assert.equal(await filter(true, channel), true)
  assert.ok(!JSON.stringify(logs).includes('secret'))
  assert.ok(!JSON.stringify(logs).includes('example.org'))
})
