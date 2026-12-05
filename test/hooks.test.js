'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register, unregister } = require('../main')
const { descriptionDigest } = require('../lib/reviews')

test('alert switch defaults preserve older destinations without writing settings', async () => {
  for (const [ saved, emailDefault, telegramDefault ] of [
    [ {}, false, false ],
    [ { 'review-alert-email': 'reviewer@example.org', 'review-telegram-bot-token': 'token' }, true, false ],
    [ { 'review-telegram-bot-token': 'token', 'review-telegram-chat-id': '-100123' }, false, true ]
  ]) {
    const registered = new Map()
    let writes = 0
    await register({
      registerHook: () => {},
      registerSetting: setting => registered.set(setting.name, setting),
      settingsManager: {
        getSetting: async name => saved[name],
        setSetting: async () => { writes++ },
        onSettingsChange: () => {}
      },
      storageManager: { getData: async () => undefined },
      getRouter: () => ({ post: () => {} }),
      peertubeHelpers: {
        logger: { info: () => {} },
        server: { getProcessRole: () => 'secondary' },
        config: { getServerConfig: () => ({ serverVersion: '8.3.2' }) }
      }
    })
    assert.equal(registered.get('review-email-enabled').default, emailDefault)
    assert.equal(registered.get('review-telegram-enabled').default, telegramDefault)
    assert.equal(writes, 0)
  }
  await unregister()
})

test('GET filters preserve PeerTube objects and log only metadata once', async () => {
  const hooks = new Map()
  const settings = []
  const log = []
  await register({
    registerHook: ({ target, handler }) => hooks.set(target, handler),
    registerSetting: setting => settings.push(setting.name),
    settingsManager: { getSetting: async () => '0', onSettingsChange: () => {} },
    getRouter: () => ({ post: () => {} }),
    storageManager: { getData: async () => undefined, storeData: async () => {} },
    peertubeHelpers: {
      logger: { info: (message, fields) => log.push({ message, fields }) },
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) }
    }
  })

  const account = { id: 7, userId: 9, description: 'https://example.org/path?password=secret' }
  assert.equal(hooks.get('filter:api.account.get.result')(account), account)
  assert.equal(hooks.get('filter:api.account.get.result')(account), account)
  const observations = log.filter(item => item.message === 'Profile link observed')
  assert.equal(observations.length, 1)
  assert.deepEqual(observations[0].fields, { kind: 'account', id: 7, field: 'description', hostCount: 1 })
  assert.ok(!JSON.stringify(log).includes('secret'))

  const channel = { id: 8, description: 'http://example.net', support: 'Fund at https://fund.example/private?token=secret', Actor: { isLocal: () => true } }
  assert.equal(hooks.get('filter:api.video-channel.get.result')(channel), channel)
  assert.deepEqual(log.filter(item => item.message === 'Profile link observed')[1].fields, { kind: 'channel', id: 8, field: 'description', hostCount: 1 })
  assert.deepEqual(log.filter(item => item.message === 'Profile link observed')[2].fields, { kind: 'channel', id: 8, field: 'support', hostCount: 1 })

  hooks.get('filter:api.account.get.result')({ id: 10, description: 'https://remote.example' })
  hooks.get('filter:api.video-channel.get.result')({ id: 11, description: 'https://remote.example', Actor: { isLocal: () => false } })
  assert.equal(log.filter(item => item.message === 'Profile link observed').length, 3)
  assert.equal(hooks.has('filter:html.client.actor.allowed.result'), false)
  assert.equal(settings.includes('profile-html-mode'), false)
})

test('PeerTube 8.3 registers the review workflow without unsupported account or HTML hooks', async () => {
  const hooks = new Map()
  const settings = []
  const routes = []
  const logs = []
  await register({
    registerHook: ({ target, handler }) => hooks.set(target, handler),
    registerSetting: setting => settings.push(setting.name),
    settingsManager: { getSetting: async () => '0', onSettingsChange: () => {} },
    storageManager: { getData: async () => undefined, storeData: async () => {} },
    getRouter: () => ({ post: path => routes.push(path) }),
    peertubeHelpers: {
      logger: { info: (message, fields) => logs.push({ message, fields }) },
      config: { getServerConfig: () => ({ serverVersion: '8.3.2' }) }
    }
  })

  assert.deepEqual(settings, [ 'review-page', 'review-sweep-minutes', 'review-email-enabled',
    'review-alert-email', 'review-telegram-enabled', 'review-telegram-bot-token', 'review-telegram-chat-id' ])
  assert.deepEqual(routes, [ '/review/monitor-status', '/review/test-email', '/review/test-telegram',
    '/review/subject', '/review/status', '/review/activity', '/review/approve', '/review/flag', '/review/clear', '/review/report' ])
  assert.equal(hooks.has('filter:api.account.get.result'), false)
  assert.equal(hooks.has('filter:html.client.actor.allowed.result'), false)
  assert.equal(hooks.has('filter:api.video-channel.get.result'), true)
  assert.equal(hooks.has('action:api.video-channel.updated'), true)
  assert.equal(hooks.has('action:api.video-channel.deleted'), true)
  assert.equal(hooks.has('action:api.user.deleted'), true)
  assert.deepEqual(logs[0], {
    message: 'Profile HTML hook disabled; review-only mode',
    fields: { serverVersion: '8.3.2' }
  })
})

test('PeerTube 9 runs scheduled checks on primary and forwards channel events without profile text', async () => {
  const hooks = new Map()
  const primaryHandlers = new Map()
  const forwarded = []
  const secondaryStore = new Map()
  let secondaryQueries = 0
  let onSecondarySettingsChange
  await register({
    registerHook: ({ target, handler }) => hooks.set(target, handler),
    registerPrimaryHandler: ({ name, handler }) => primaryHandlers.set(name, handler),
    registerSetting: () => {},
    settingsManager: {
      getSetting: async () => '5',
      onSettingsChange: callback => { onSecondarySettingsChange = callback }
    },
    storageManager: {
      getData: async key => secondaryStore.get(key),
      storeData: async (key, value) => secondaryStore.set(key, value)
    },
    getRouter: () => ({ post: () => {} }),
    peertubeHelpers: {
      logger: { info: () => {}, error: () => {} },
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      database: { query: async () => { secondaryQueries++; return [] } },
      user: { getAuthUser: async res => res.authUser },
      server: {
        getProcessRole: () => 'secondary',
        callPrimary: async options => {
          forwarded.push(options)
          return { scheduled: true }
        }
      }
    }
  })

  await onSecondarySettingsChange({ 'review-sweep-minutes': '5' })
  assert.equal(secondaryQueries, 0)
  assert.equal(secondaryStore.size, 0)
  const description = 'Visit https://example.org/private?token=secret'
  const support = 'Sponsor at https://fund.example/private?token=secret'
  hooks.get('action:api.video-channel.updated')({ videoChannel: { id: 8, description, support } })
  assert.deepEqual(forwarded, [ {
    name: 'review-channel-description', payload: { id: 8, digest: descriptionDigest(description), supportDigest: descriptionDigest(support) }
  } ])
  assert.ok(!JSON.stringify(forwarded).includes('secret'))
  assert.equal(forwarded.length, 1, 'Only the channel hook calls the primary process')
  assert.equal(secondaryQueries, 0)
  hooks.get('action:api.video-channel.deleted')({ videoChannel: { id: 8 } })
  hooks.get('action:api.user.deleted')({ user: {
    id: 4, Account: { id: 7, VideoChannels: [ { id: 8 }, { id: 9 } ] }
  } })
  assert.deepEqual(forwarded.slice(1), [
    { name: 'forget-deleted-profiles', payload: { subjects: [ { kind: 'channel', id: 8 } ] } },
    { name: 'forget-deleted-profiles', payload: { subjects: [
      { kind: 'account', id: 7 }, { kind: 'channel', id: 8 }, { kind: 'channel', id: 9 }
    ] } }
  ])
  hooks.get('action:api.user.deleted')({ user: {
    id: 5, Account: { id: 10, VideoChannels: Array.from({ length: 205 }, (_, i) => ({ id: i + 100 })) }
  } })
  assert.deepEqual(forwarded.slice(3).map(call => call.payload.subjects.length), [ 100, 100, 6 ])
  assert.equal(secondaryQueries, 0)
  await unregister()

  const primaryStore = new Map()
  let primaryQueries = 0
  await register({
    registerHook: () => {},
    registerPrimaryHandler: ({ name, handler }) => primaryHandlers.set(name, handler),
    registerSetting: () => {},
    settingsManager: { getSetting: async () => '5', onSettingsChange: () => {} },
    storageManager: {
      getData: async key => primaryStore.get(key),
      storeData: async (key, value) => primaryStore.set(key, value)
    },
    getRouter: () => ({ post: () => {} }),
    peertubeHelpers: {
      logger: { info: () => {}, error: () => {} },
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      database: { query: async () => { primaryQueries++; return [ { now: '2026-12-03T10:00:00.000Z' } ] } },
      server: { getProcessRole: () => 'primary', callPrimary: async () => ({ scheduled: true }) }
    }
  })
  assert.equal(primaryQueries, 1)
  assert.ok(primaryStore.has('monitor-cursor:account'))
  assert.ok(primaryStore.has('monitor-cursor:channel'))
  assert.deepEqual(primaryHandlers.get('review-channel-description')({ id: 8, digest: descriptionDigest(description) }),
    { scheduled: true })
  assert.deepEqual(primaryHandlers.get('review-channel-description')({ id: 8, digest: 'bad' }),
    { scheduled: false })
  assert.deepEqual(primaryHandlers.get('forget-deleted-profiles')({ subjects: [
    { kind: 'account', id: 7 }, { kind: 'channel', id: 8 }, { kind: 'channel', id: 'bad' }
  ] }), { scheduled: 2 })
  assert.deepEqual(primaryHandlers.get('forget-deleted-profiles')({ subjects: Array(101).fill({ kind: 'account', id: 7 }) }),
    { scheduled: 0 })
  assert.deepEqual([ ...primaryHandlers.keys() ], [ 'review-channel-description', 'forget-deleted-profiles' ])
  await unregister()
})
