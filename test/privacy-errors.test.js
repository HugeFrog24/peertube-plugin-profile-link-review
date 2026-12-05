'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')

test('database failure logs a bounded error name without attacker text', async () => {
  const routes = new Map()
  const logs = []
  await register({
    registerHook: () => {},
    registerSetting: () => {},
    settingsManager: { getSetting: async () => '0', onSettingsChange: () => {} },
    storageManager: { getData: async () => null, storeData: async () => {}, deleteData: async () => {} },
    getRouter: () => ({ post: (route, ...handlers) => routes.set(route, handlers) }),
    peertubeHelpers: {
      config: { getServerConfig: async () => ({ serverVersion: '8.3.2' }) },
      logger: { info: () => {}, error: (message, fields) => logs.push({ message, fields }) },
      user: { getAuthUser: async () => ({ id: 1, role: 0 }) },
      database: { query: async () => {
        const error = new Error('private description')
        error.name = 'secret@example.invalid/private'
        throw error
      } }
    }
  })
  const [ auth, handler ] = routes.get('/review/subject')
  const req = { body: { kind: 'account', id: 1 } }
  const res = {
    locals: {}, statusCode: 200,
    status (code) { this.statusCode = code; return this },
    json (body) { this.body = body; return this }
  }
  await auth(req, res, () => handler(req, res))
  assert.equal(res.statusCode, 500)
  assert.equal(logs[0].fields.errorName, 'Error')
  assert.ok(!JSON.stringify(logs).includes('secret@example.invalid'))
  assert.ok(!JSON.stringify(logs).includes('private description'))
})
