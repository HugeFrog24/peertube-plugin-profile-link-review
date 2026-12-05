'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register } = require('../main')

test('focused alert lookup reads one current local subject for an administrator', async () => {
  const routes = new Map()
  const queries = []
  const accounts = new Map([
    [ 7, { handle: 'creator', description: 'First https://example.org', userId: 20, role: 2 } ],
    [ 9, { handle: 'staff', description: 'Staff text', userId: 21, role: 0 } ]
  ])
  const channels = new Map([
    [ 8, { handle: 'creator_channel', description: 'Contact creator@example.org', userId: 20, role: 2 } ]
  ])
  const errors = []

  await register({
    registerHook: () => {},
    registerSetting: () => {},
    settingsManager: { getSetting: async () => '0', onSettingsChange: () => {} },
    getRouter: () => ({ post: (path, ...handlers) => routes.set(path, handlers) }),
    storageManager: { getData: async () => undefined, storeData: async () => {} },
    peertubeHelpers: {
      config: { getServerConfig: () => ({ serverVersion: '9.0.0' }) },
      logger: { info: () => {}, error: (message, fields) => errors.push({ message, fields }) },
      user: { getAuthUser: async res => res.authUser },
      database: { query: async (sql, options) => {
        queries.push({ sql, bind: options.bind })
        const source = sql.includes('FROM "videoChannel"') ? channels : accounts
        return source.has(options.bind.id) ? [ source.get(options.bind.id) ] : []
      } }
    }
  })

  async function call (body, authUser = { id: 1, role: 0 }) {
    const [ auth, handler ] = routes.get('/review/subject')
    const req = { body }
    const res = {
      authUser, locals: {}, statusCode: 200,
      status (code) { this.statusCode = code; return this },
      json (value) { this.body = value; return this }
    }
    await auth(req, res, () => handler(req, res))
    return res
  }

  assert.equal((await call({ kind: 'account', id: 7 }, null)).statusCode, 401)
  assert.equal((await call({ kind: 'account', id: 7 }, { id: 2, role: 1 })).statusCode, 403)
  assert.equal((await call({ kind: 'account', id: '7' })).statusCode, 400)
  assert.equal(queries.length, 0)

  const account = await call({ kind: 'account', id: 7 })
  assert.deepEqual(account.body.item, {
    kind: 'account', id: 7, handle: 'creator', description: 'First https://example.org', userId: 20
  })
  assert.match(queries[0].sql, /x\."serverId" IS NULL/)
  accounts.get(7).description = 'Edited ordinary prose'
  assert.equal((await call({ kind: 'account', id: 7 })).body.item.description, 'Edited ordinary prose')
  assert.equal((await call({ kind: 'channel', id: 8 })).body.item.handle, 'creator_channel')
  assert.equal((await call({ kind: 'account', id: 9 })).statusCode, 403)
  assert.equal((await call({ kind: 'channel', id: 999 })).statusCode, 404)
  assert.deepEqual(errors, [])
})
