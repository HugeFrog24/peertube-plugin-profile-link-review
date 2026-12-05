'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')

test('test email route is administrator-only and ignores a supplied recipient', async () => {
  const routes = new Map()
  const saved = new Map()
  const jobs = []
  const logs = []
  let emailEnabled = true
  await register({
    registerHook: () => {},
    registerSetting: () => {},
    settingsManager: {
      getSetting: async name => name === 'review-sweep-minutes' ? '0'
        : name === 'review-email-enabled' ? emailEnabled : 'reviewer@example.org',
      onSettingsChange: () => {}
    },
    getRouter: () => ({ post: (path, ...handlers) => routes.set(path, handlers) }),
    storageManager: {
      getData: async key => saved.get(key),
      storeData: async (key, value) => saved.set(key, value)
    },
    peertubeHelpers: {
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      logger: { info: (message, fields) => logs.push({ message, fields }),
        error: (message, fields) => logs.push({ message, fields }) },
      user: { getAuthUser: async res => res.authUser },
      email: { createJob: async job => jobs.push(job) }
    }
  })

  async function call (path, authUser, body = {}) {
    const [ auth, handler ] = routes.get(path)
    const req = { body }
    const res = {
      authUser, locals: {}, statusCode: 200,
      status (code) { this.statusCode = code; return this },
      json (value) { this.body = value; return this }
    }
    await auth(req, res, () => handler(req, res))
    return res
  }

  assert.equal((await call('/review/test-email', null)).statusCode, 401)
  assert.equal((await call('/review/test-email', { id: 2, role: 1 })).statusCode, 403)
  assert.equal(jobs.length, 0)

  const admin = { id: 1, role: 0 }
  const first = await call('/review/test-email', admin, { to: { email: 'other@example.org' } })
  assert.equal(first.statusCode, 200)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].to.email, 'reviewer@example.org')
  assert.equal(jobs[0].action, undefined)
  assert.ok(!JSON.stringify({ response: first.body, saved: [...saved], logs }).includes('reviewer@example.org'))
  assert.ok(!JSON.stringify({ response: first.body, saved: [...saved], logs }).includes('other@example.org'))

  const second = await call('/review/test-email', admin)
  assert.equal(second.statusCode, 429)
  assert.equal(jobs.length, 1)
  const status = await call('/review/monitor-status', admin)
  assert.equal(status.body.lastTestEmailJobQueuedAt, first.body.queuedAt)
  assert.equal(status.body.nextTestEmailAllowedAt, first.body.retryAt)
  emailEnabled = false
  assert.equal((await call('/review/test-email', admin)).statusCode, 400)
  assert.equal((await call('/review/monitor-status', admin)).body.emailConfigured, false)
  assert.equal(jobs.length, 1)
})
