'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')
const { descriptionDigest, reportKey } = require('../lib/reviews')

test('native reports use the current local description, owner account, and admin session once per digest', async () => {
  const routes = new Map()
  const saved = new Map()
  const logs = []
  const calls = []
  const previousFetch = globalThis.fetch
  let accountDescription = 'Visit https://account.example/private?token=secret'
  let channelDescription = 'See channel.example/offer?token=private'
  let proseDescription = 'Ordinary profile text.'
  let nextId = 50
  let failLookup = false

  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    return { ok: true, json: async () => ({ abuse: { id: ++nextId } }) }
  }
  try {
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
        config: {
          getServerConfig: () => ({ serverVersion: '9.0.0' }),
          getWebserverUrl: () => 'https://peertube.example.org'
        },
        logger: { info: (message, fields) => logs.push({ message, fields }), error: (message, fields) => logs.push({ message, fields }) },
        user: { getAuthUser: async res => res.authUser },
        database: { query: async (sql, options) => {
          if (failLookup) throw new Error('private database connection detail')
          const id = options.bind.id
          if (sql.includes('"videoChannel"')) {
            assert.equal(id, 8)
            return [ { description: channelDescription, name: 'sample_channel', ownerAccountId: 7, role: 2 } ]
          }
          if (id === 9) return [ { description: proseDescription, ownerAccountId: 9, role: 2 } ]
          if (id === 10) return [ { description: 'https://staff.example', ownerAccountId: 10, role: 0 } ]
          assert.equal(id, 7)
          return [ { description: accountDescription, ownerAccountId: 7, role: 2 } ]
        } }
      }
    })

    async function call (path, body, authUser = { id: 3, role: 0 }, authorization = 'Bearer test-admin-token') {
      const [ auth, handler ] = routes.get(path)
      const req = { body, headers: { authorization } }
      const res = {
        authUser, locals: {}, statusCode: 200,
        status (code) { this.statusCode = code; return this },
        json (value) { this.body = value; return this }
      }
      await auth(req, res, () => handler(req, res))
      return res
    }

    const accountDigest = descriptionDigest(accountDescription)
    const account = { kind: 'account', id: 7, expectedDigest: accountDigest }
    assert.equal((await call('/review/report', account, null)).statusCode, 401)
    assert.equal((await call('/review/report', account, { id: 4, role: 1 })).statusCode, 403)
    assert.equal((await call('/review/report', account, undefined, '')).statusCode, 401)
    assert.equal(calls.length, 0)

    const first = await call('/review/report', account)
    assert.deepEqual(first.body, { reportId: 51, alreadyReported: false })
    assert.equal(calls[0].url, 'https://peertube.example.org/api/v1/abuses')
    assert.equal(calls[0].options.redirect, 'error')
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-admin-token')
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      account: { id: 7 },
      predefinedReasons: [ 'spamOrMisleading' ],
      reason: 'Profile link review: HTTP(S) link in account description. Check the current description before acting.'
    })
    assert.equal(saved.get(reportKey('account', 7)).digest, accountDigest)
    assert.equal((await call('/review/report', account)).body.reportId, 51)
    assert.equal(calls.length, 1)
    const status = await call('/review/status', { items: [ { kind: 'account', id: 7, digest: accountDigest } ] })
    assert.equal(status.body.data[0].reportId, 51)

    accountDescription = 'Changed https://second.example/path?secret=hidden'
    assert.equal((await call('/review/report', account)).statusCode, 409)
    const nextDigest = descriptionDigest(accountDescription)
    assert.equal((await call('/review/status', { items: [ { kind: 'account', id: 7, digest: nextDigest } ] })).body.data[0].reportId, null)
    assert.equal((await call('/review/report', { ...account, expectedDigest: nextDigest })).body.reportId, 52)

    const channel = { kind: 'channel', id: 8, expectedDigest: descriptionDigest(channelDescription) }
    assert.equal((await call('/review/report', channel)).body.reportId, 53)
    assert.equal(JSON.parse(calls[2].options.body).account.id, 7)
    assert.match(JSON.parse(calls[2].options.body).reason, /channel \/c\/sample_channel description/)
    assert.equal(saved.get(reportKey('channel', 8)).abuseId, 53)

    const prose = { kind: 'account', id: 9, expectedDigest: descriptionDigest(proseDescription) }
    assert.equal((await call('/review/report', prose)).statusCode, 409)
    await call('/review/flag', prose)
    assert.equal((await call('/review/report', prose)).body.reportId, 54)
    assert.match(JSON.parse(calls[3].options.body).reason, /manual flag/)
    const staff = { kind: 'account', id: 10, expectedDigest: descriptionDigest('https://staff.example') }
    assert.equal((await call('/review/report', staff)).statusCode, 403)
    proseDescription = 'New text with https://example.org'
    const approvedDigest = descriptionDigest(proseDescription)
    assert.equal((await call('/review/approve', { kind: 'account', id: 9, expectedDigest: approvedDigest })).statusCode, 200)
    assert.equal((await call('/review/report', { ...prose, expectedDigest: approvedDigest })).statusCode, 409)
    assert.equal(calls.length, 4)

    accountDescription = 'Another https://account.example/private?token=unknown'
    const uncertain = { ...account, expectedDigest: descriptionDigest(accountDescription) }
    globalThis.fetch = async () => { throw new Error('connection reset after request with token=unknown') }
    const lostResponse = await call('/review/report', uncertain)
    assert.equal(lostResponse.statusCode, 502)
    assert.equal(lostResponse.body.outcomeUnknown, true)
    assert.match(lostResponse.body.error, /Check the moderation queue/)
    assert.equal(saved.get(reportKey('account', 7)).digest, nextDigest)

    globalThis.fetch = async () => ({ ok: false, status: 429 })
    const refused = await call('/review/report', uncertain)
    assert.equal(refused.statusCode, 429)
    assert.equal(refused.body.outcomeUnknown, undefined)

    globalThis.fetch = async () => ({ ok: false, status: 502 })
    const serverError = await call('/review/report', uncertain)
    assert.equal(serverError.statusCode, 502)
    assert.equal(serverError.body.outcomeUnknown, true)
    failLookup = true
    const notAttempted = await call('/review/report', uncertain)
    assert.equal(notAttempted.statusCode, 500)
    assert.equal(notAttempted.body.outcomeUnknown, false)
    assert.match(notAttempted.body.error, /no report request was sent/)
    assert.ok(!JSON.stringify(logs).includes('secret'))
    assert.ok(!JSON.stringify(logs).includes('token=unknown'))
    assert.ok(!JSON.stringify(logs).includes('private database connection detail'))
    assert.ok(!JSON.stringify([...saved]).includes('test-admin-token'))
  } finally {
    globalThis.fetch = previousFetch
  }
})
