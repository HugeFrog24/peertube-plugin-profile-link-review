'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { register, unregister } = require('../main')

test('Telegram test route is administrator-only and ignores request-supplied recipients', async () => {
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi'
  const chatId = '-1001234567890'
  const routes = new Map()
  const saved = new Map()
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options })
    return { status: 200, ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) }
  }
  try {
    await register({
      registerHook: () => {}, registerSetting: () => {},
      settingsManager: {
        getSetting: async name => ({
          'review-sweep-minutes': '0', 'review-telegram-bot-token': token,
          'review-telegram-chat-id': chatId, 'review-alert-email': ''
        })[name],
        onSettingsChange: () => {}
      },
      storageManager: {
        getData: async key => saved.get(key), storeData: async (key, value) => saved.set(key, value)
      },
      getRouter: () => ({ post: (path, ...handlers) => routes.set(path, handlers) }),
      peertubeHelpers: {
        config: { getServerConfig: () => ({ serverVersion: '9.0.0' }),
          getWebserverUrl: () => 'https://peertube.example.org' },
        logger: { info: () => {}, error: () => {} },
        user: { getAuthUser: async res => res.authUser }
      }
    })

    async function call (authUser, body = {}) {
      const [ auth, handler ] = routes.get('/review/test-telegram')
      const req = { body }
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
    assert.equal(calls.length, 0)
    const result = await call({ id: 1, role: 0 }, { chat_id: '999999', token: 'other' })
    assert.equal(result.statusCode, 200)
    assert.equal(calls.length, 1)
    assert.equal(JSON.parse(calls[0].options.body).chat_id, chatId)
    assert.equal((await call({ id: 1, role: 0 })).statusCode, 429)
    assert.ok(!JSON.stringify({ saved: [...saved], result: result.body }).includes(token))
    assert.ok(!JSON.stringify(result.body).includes(chatId))
  } finally {
    await unregister()
    globalThis.fetch = originalFetch
  }
})
