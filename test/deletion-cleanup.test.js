'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createDeletionCleanup } = require('../lib/deletion-cleanup')

function fixture () {
  const stored = new Set([
    'review-v1-account-7', 'native-report-v1-account-7', 'monitor-seen:account:7',
    'review-v1-channel-8', 'native-report-v1-channel-8', 'monitor-seen:channel:8',
    'review-v1-channel-support-8', 'native-report-v1-channel-support-8', 'monitor-seen:channel-support:8'
  ])
  const timers = []
  const queries = []
  const logs = []
  let present = false
  let failDeleteOnce = false
  let failDeleteAlways = false
  const confirmed = []
  const cleanup = createDeletionCleanup({
    database: { query: async (sql, options) => {
      queries.push({ sql, options })
      return present ? [ { '?column?': 1 } ] : []
    } },
    storageManager: { deleteData: async key => {
      if (failDeleteOnce || failDeleteAlways) {
        failDeleteOnce = false
        throw new Error('Sample storage failure with private text')
      }
      stored.delete(key)
    } },
    onDeleted: async (kind, id) => { confirmed.push({ kind, id }) },
    logger: { info: (message, fields) => logs.push({ message, fields }), error: (message, fields) => logs.push({ message, fields }) },
    timers: {
      setTimeout (fn, delay) {
        const timer = { fn, delay, unref () {} }
        timers.push(timer)
        return timer
      },
      clearTimeout (timer) {
        const index = timers.indexOf(timer)
        if (index >= 0) timers.splice(index, 1)
      }
    }
  })
  async function next () {
    const timer = timers.shift()
    assert.ok(timer)
    assert.equal(timer.delay, 2000)
    await timer.fn()
  }
  return {
    cleanup, stored, timers, queries, logs, confirmed, next,
    setPresent: value => { present = value },
    failNextDelete: () => { failDeleteOnce = true },
    failDeletes: () => { failDeleteAlways = true }
  }
}

test('deleted accounts and channels lose review, report and seen records after the database confirms deletion', async () => {
  const f = fixture()
  assert.equal(f.cleanup.schedule('account', 7), true)
  assert.equal(f.cleanup.schedule('account', 7), true, 'duplicate hooks share one pending check')
  assert.equal(f.cleanup.schedule('channel', 8), true)
  assert.equal(f.timers.length, 2)
  await f.next()
  await f.next()
  assert.equal(f.stored.size, 0)
  assert.equal(f.queries.length, 2)
  assert.match(f.queries[0].sql, /FROM "account"/)
  assert.match(f.queries[1].sql, /FROM "videoChannel"/)
  assert.deepEqual(f.queries.map(query => query.options.bind.id), [ 7, 8 ])
  assert.deepEqual(f.confirmed, [ { kind: 'account', id: 7 }, { kind: 'channel', id: 8 } ])
  assert.equal(f.logs.filter(item => item.message === 'Deleted profile review records removed').length, 2)
})

test('a channel deletion that rolls back preserves all records', async () => {
  const f = fixture()
  f.setPresent(true)
  f.cleanup.schedule('channel', 8)
  await f.next()
  await f.next()
  await f.next()
  assert.equal(f.timers.length, 0)
  assert.equal(f.stored.size, 9)
  assert.equal(f.queries.length, 3)
  assert.deepEqual(f.confirmed, [])
})

test('a transient storage failure retries cleanup without logging private exception text', async () => {
  const f = fixture()
  f.failNextDelete()
  f.cleanup.schedule('account', 7)
  await f.next()
  assert.equal(f.timers.length, 1)
  await f.next()
  assert.equal(f.stored.size, 6)
  assert.equal(JSON.stringify(f.logs).includes('private text'), false)
})

test('a persistent storage failure logs only a bounded error name after retries', async () => {
  const f = fixture()
  f.failDeletes()
  f.cleanup.schedule('account', 7)
  await f.next()
  await f.next()
  await f.next()
  assert.equal(f.timers.length, 0)
  assert.equal(f.stored.size, 9)
  assert.deepEqual(f.logs, [ {
    message: 'Cannot clear deleted profile review records',
    fields: { kind: 'account', id: 7, errorName: 'Error' }
  } ])
})

test('invalid references are ignored and unregister cancels pending cleanup', () => {
  const f = fixture()
  assert.equal(f.cleanup.schedule('account', '7'), false)
  assert.equal(f.cleanup.schedule('remote', 7), false)
  f.cleanup.schedule('account', 7)
  f.cleanup.stop()
  assert.equal(f.timers.length, 0)
  assert.equal(f.stored.size, 9)
})
