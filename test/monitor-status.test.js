'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')

test('monitor status route is admin-only and exposes no alert address', async () => {
  const routes = new Map()
  const saved = new Map([
    [ 'monitor-health:sweep', { lastSuccessAt: '2026-12-03T10:00:00.000Z', accountsChecked: 2, channelsChecked: 1,
      accountBacklog: false, channelBacklog: true } ],
    [ 'monitor-health:error', { at: '2026-12-03T08:00:00.000Z', name: 'Error' } ],
    [ 'monitor-health:email', { queuedAt: '2026-12-03T09:00:00.000Z' } ]
  ])
  await register({
    registerHook: () => {},
    registerSetting: () => {},
    settingsManager: {
      getSetting: async name => name === 'review-sweep-minutes' ? '0'
        : name === 'review-email-enabled' ? true : 'private@example.org',
      onSettingsChange: () => {}
    },
    getRouter: () => ({ post: (path, ...handlers) => routes.set(path, handlers) }),
    storageManager: { getData: async key => saved.get(key), storeData: async () => {} },
    peertubeHelpers: {
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      logger: { info: () => {}, error: () => {} },
      user: { getAuthUser: async res => res.authUser }
    }
  })

  async function call (authUser) {
    const [ auth, handler ] = routes.get('/review/monitor-status')
    const req = { body: {} }
    const res = {
      authUser, locals: {}, statusCode: 200,
      status (code) { this.statusCode = code; return this },
      json (value) { this.body = value; return this }
    }
    await auth(req, res, () => handler(req, res))
    return res
  }

  assert.equal((await call(null)).statusCode, 401)
  assert.equal((await call({ id: 2, role: 1 })).statusCode, 403)
  const response = await call({ id: 1, role: 0 })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.enabled, false)
  assert.equal(response.body.overdue, false)
  assert.equal(response.body.emailConfigured, true)
  assert.equal(response.body.emailInvalid, false)
  assert.equal(response.body.lastSuccess.channelsChecked, 1)
  assert.equal(response.body.lastSuccess.channelBacklog, true)
  assert.equal(response.body.lastError.name, 'Error')
  assert.equal(response.body.lastEmailJobQueuedAt, '2026-12-03T09:00:00.000Z')
  assert.ok(!JSON.stringify(response.body).includes('private@example.org'))
})
