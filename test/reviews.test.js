'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')
const { descriptionDigest, reviewKey } = require('../lib/reviews')

test('approval is admin-only, checks current local description, and expires on edit', async () => {
  const routes = new Map()
  const saved = new Map()
  const logs = []
  let description = 'See https://example.org/private?token=secret'
  let channelDescription = 'Ordinary channel prose.'
  let channelSupport = 'Sponsor at https://fund.example/private?token=secret'

  await register({
    registerHook: () => {},
    registerSetting: () => {},
    settingsManager: { getSetting: async () => '0', onSettingsChange: () => {} },
    getRouter: () => ({ post: (path, ...handlers) => routes.set(path, handlers) }),
    storageManager: {
      getData: async key => saved.get(key),
      storeData: async (key, value) => saved.set(key, value),
      deleteData: async key => saved.delete(key)
    },
    peertubeHelpers: {
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      logger: { info: (message, fields) => logs.push({ message, fields }), error: () => {} },
      user: { getAuthUser: async res => res.authUser },
      database: { query: async (sql, options) => {
        if (sql.includes('"videoChannel"')) {
          assert.equal(options.bind.id, 8)
          return [ { description: channelDescription, support: channelSupport } ]
        }
        assert.match(sql, /"account"/)
        assert.equal(options.bind.id, 7)
        return [ { description } ]
      } }
    }
  })

  async function call (path, body, authUser = { id: 3, role: 0 }) {
    const [ auth, handler ] = routes.get(path)
    const req = { body }
    const res = {
      authUser,
      locals: {},
      statusCode: 200,
      status (code) { this.statusCode = code; return this },
      json (value) { this.body = value; return this }
    }
    await auth(req, res, () => handler(req, res))
    return res
  }

  const digest = descriptionDigest(description)
  const item = { kind: 'account', id: 7, digest }
  assert.equal((await call('/review/status', { items: [ item ] })).body.data[0].status, 'pending')
  assert.equal((await call('/review/approve', { kind: 'account', id: 7, expectedDigest: digest }, null)).statusCode, 401)
  assert.equal((await call('/review/approve', { kind: 'account', id: 7, expectedDigest: digest }, { id: 4, role: 2 })).statusCode, 403)

  description = 'Changed https://another.example'
  assert.equal((await call('/review/approve', { kind: 'account', id: 7, expectedDigest: digest })).statusCode, 409)
  assert.equal(saved.size, 0)

  const currentDigest = descriptionDigest(description)
  assert.equal((await call('/review/approve', { kind: 'account', id: 7, expectedDigest: currentDigest })).statusCode, 200)
  assert.equal(saved.get(reviewKey('account', 7)).digest, currentDigest)
  assert.equal((await call('/review/status', { items: [ { ...item, digest: currentDigest } ] })).body.data[0].status, 'approved')

  description = 'Changed again https://third.example'
  const thirdDigest = descriptionDigest(description)
  assert.equal((await call('/review/status', { items: [ { ...item, digest: thirdDigest } ] })).body.data[0].status, 'pending')
  assert.equal((await call('/review/flag', { kind: 'account', id: 7, expectedDigest: thirdDigest }, null)).statusCode, 401)
  assert.equal((await call('/review/flag', { kind: 'account', id: 7, expectedDigest: thirdDigest }, { id: 4, role: 2 })).statusCode, 403)
  assert.equal((await call('/review/flag', { kind: 'account', id: 7, expectedDigest: thirdDigest })).body.status, 'flagged')
  assert.equal((await call('/review/status', { items: [ { ...item, digest: thirdDigest } ] })).body.data[0].status, 'flagged')

  description = 'Edited ordinary prose.'
  const editedStatus = await call('/review/status', { items: [ { ...item, digest: descriptionDigest(description) } ] })
  assert.equal(editedStatus.body.data[0].status, 'pending')
  assert.equal((await call('/review/clear', { kind: 'account', id: 7, expectedDigest: thirdDigest })).statusCode, 409)
  assert.equal((await call('/review/flag', { kind: 'account', id: 7, expectedDigest: thirdDigest })).statusCode, 409)
  description = 'Changed again https://third.example'
  assert.equal((await call('/review/clear', { kind: 'account', id: 7, expectedDigest: thirdDigest })).body.status, 'pending')
  assert.equal(saved.has(reviewKey('account', 7)), false)

  const channelDigest = descriptionDigest(channelDescription)
  assert.equal((await call('/review/flag', { kind: 'channel', id: 8, expectedDigest: channelDigest })).body.status, 'flagged')
  const channelStatus = await call('/review/status', { items: [ { kind: 'channel', id: 8, digest: channelDigest } ] })
  assert.equal(channelStatus.body.data[0].status, 'flagged')
  assert.equal((await call('/review/status', { items: [ { ...item, digest: thirdDigest } ] })).body.data[0].status, 'pending')
  channelDescription = 'Edited channel prose.'
  assert.equal((await call('/review/clear', { kind: 'channel', id: 8, expectedDigest: channelDigest })).statusCode, 409)
  const supportDigest = descriptionDigest(channelSupport)
  const support = { kind: 'channel', id: 8, field: 'support', digest: supportDigest }
  assert.equal((await call('/review/approve', { ...support, expectedDigest: supportDigest })).body.status, 'approved')
  assert.equal(saved.get(reviewKey('channel', 8, 'support')).digest, supportDigest)
  assert.equal((await call('/review/status', { items: [ support ] })).body.data[0].status, 'approved')
  assert.equal((await call('/review/status', { items: [ { kind: 'channel', id: 8, digest: descriptionDigest(channelDescription) } ] })).body.data[0].status, 'pending')
  channelSupport = 'Sponsor at https://new-fund.example'
  assert.equal((await call('/review/approve', { ...support, expectedDigest: supportDigest })).statusCode, 409)
  assert.equal((await call('/review/status', { items: [ { ...support, digest: descriptionDigest(channelSupport) } ] })).body.data[0].status, 'pending')
  assert.equal((await call('/review/status', { items: [ { kind: 'account', id: 7, field: 'support', digest: supportDigest } ] })).statusCode, 400)
  assert.ok(!JSON.stringify(logs).includes('secret'))
})
