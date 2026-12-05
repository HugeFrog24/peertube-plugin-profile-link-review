'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')

test('owner activity route is admin-only, bounded, and returns PeerTube-style counts', async () => {
  const routes = new Map()
  const queries = []
  await register({
    registerHook: () => {},
    registerSetting: () => {},
    settingsManager: { getSetting: async () => '0', onSettingsChange: () => {} },
    storageManager: { getData: async () => undefined, storeData: async () => {} },
    getRouter: () => ({ post: (path, ...handlers) => routes.set(path, handlers) }),
    peertubeHelpers: {
      logger: { info: () => {}, error: () => {} },
      config: { getServerConfig: () => ({ serverVersion: '8.3.2' }) },
      user: { getAuthUser: async res => res.authUser },
      database: { query: async (sql, options) => {
        queries.push({ sql, options })
        assert.match(sql, /"videoChannel"/)
        assert.match(sql, /"videoComment"/)
        assert.match(sql, /ANY\(\$userIds::integer\[\]\)/)
        return [
          { userId: 7, videosCount: '0', commentsCount: '0' },
          { userId: 8, videosCount: '3', commentsCount: '12' }
        ]
      } }
    }
  })

  async function call (userIds, authUser = { id: 1, role: 0 }) {
    const [ auth, handler ] = routes.get('/review/activity')
    const req = { body: { userIds } }
    const res = {
      authUser, locals: {}, statusCode: 200,
      status (code) { this.statusCode = code; return this },
      json (body) { this.body = body; return this }
    }
    await auth(req, res, () => handler(req, res))
    return res
  }

  assert.equal((await call([ 7 ], null)).statusCode, 401)
  assert.equal((await call([ 7 ], { id: 2, role: 2 })).statusCode, 403)
  assert.equal((await call([ -1 ])).statusCode, 400)
  assert.equal((await call([ 7.5 ])).statusCode, 400)
  assert.equal((await call(Array(101).fill(7))).statusCode, 400)
  assert.deepEqual((await call([])).body, { data: [] })
  assert.equal(queries.length, 0)

  const result = await call([ 7, 8, 7 ])
  assert.equal(result.statusCode, 200)
  assert.deepEqual(queries[0].options, { type: 'SELECT', bind: { userIds: [ 7, 8 ] } })
  assert.deepEqual(result.body.data, [
    { userId: 7, videosCount: 0, commentsCount: 0 },
    { userId: 8, videosCount: 3, commentsCount: 12 }
  ])
})
