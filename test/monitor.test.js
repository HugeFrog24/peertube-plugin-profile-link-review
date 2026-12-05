'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createMonitor, intervalMinutes } = require('../lib/monitor')
const { descriptionDigest, reviewKey } = require('../lib/reviews')

function fixture ({ saved = new Map(), initialNow = '2026-12-03T10:00:00.000Z', alertTransports = [] } = {}) {
  const jobs = []
  const logs = []
  const timerQueue = []
  const records = { account: [], channel: [] }
  let now = initialNow
  let alertEmail = 'reviewer@example.org'
  let failScan = false
  let failHealthWrite = false
  let failEmail = false
  let failTestFinalWrite = false
  let afterScan
  let beforeDatabaseNow
  let beforeById
  let beforeCursorStore
  let beforeEmailJob
  let beforeStoreSeen

  const monitor = createMonitor({
    clock: () => new Date(now),
    alertTransports,
    settingsManager: { getSetting: async name => name === 'review-sweep-minutes' ? '5'
      : name === 'review-email-enabled' ? true : alertEmail },
    storageManager: {
      getData: async key => saved.get(key),
      storeData: async (key, value) => {
        if (key.startsWith('monitor-cursor:') && beforeCursorStore) await beforeCursorStore(key)
        if (key.startsWith('monitor-seen:') && beforeStoreSeen) await beforeStoreSeen()
        if (failHealthWrite && key.startsWith('monitor-health:')) throw new Error('Sample health storage failure')
        if (failTestFinalWrite && key === 'monitor-health:test-email' && value.queuedAt) {
          throw new Error('Sample test email status failure')
        }
        saved.set(key, value)
      },
      deleteData: async key => saved.delete(key)
    },
    timers: {
      setTimeout (fn, delay) {
        const timer = { fn, delay, unref () {} }
        timerQueue.push(timer)
        return timer
      },
      clearTimeout (timer) {
        const index = timerQueue.indexOf(timer)
        if (index >= 0) timerQueue.splice(index, 1)
      }
    },
    peertubeHelpers: {
      logger: { info: (message, fields) => logs.push({ message, fields }), error: (message, fields) => logs.push({ message, fields }) },
      config: { getWebserverUrl: () => 'https://peertube.example.org' },
      email: { createJob: async job => {
        if (failEmail) throw new Error('Sample private mail failure')
        if (beforeEmailJob) await beforeEmailJob()
        jobs.push(job)
      } },
      database: { query: async (sql, options) => {
        if (sql.startsWith('SELECT CURRENT_TIMESTAMP')) {
          if (beforeDatabaseNow) await beforeDatabaseNow()
          return [ { now } ]
        }
        if (failScan) throw new Error('Sample database failure')
        const kind = sql.includes('FROM "videoChannel" c') ? 'channel' : 'account'
        if (options.bind?.id) {
          if (beforeById) await beforeById(kind)
          return records[kind].filter(row => row.id === options.bind.id && row.role === 2)
        }
        const { upper, lastAt, lastId } = options.bind
        const rows = records[kind]
          .filter(row => row.role === 2 && row.updatedAt <= upper && (row.updatedAt > lastAt || (row.updatedAt === lastAt && row.id > lastId)))
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id)
          .slice(0, 100)
          .map(row => ({ ...row }))
        if (afterScan) {
          const callback = afterScan
          if (await callback(kind) !== false) afterScan = undefined
        }
        return rows
      } }
    }
  })

  return {
    monitor, saved, jobs, logs, records, timerQueue,
    setNow: value => { now = value },
    setAlertEmail: value => { alertEmail = value },
    setFailScan: value => { failScan = value },
    setFailHealthWrite: value => { failHealthWrite = value },
    setFailEmail: value => { failEmail = value },
    setFailTestFinalWrite: value => { failTestFinalWrite = value },
    setAfterScan: callback => { afterScan = callback },
    setBeforeDatabaseNow: callback => { beforeDatabaseNow = callback },
    setBeforeById: callback => { beforeById = callback },
    setBeforeCursorStore: callback => { beforeCursorStore = callback },
    setBeforeEmailJob: callback => { beforeEmailJob = callback },
    setBeforeStoreSeen: callback => { beforeStoreSeen = callback },
    async fireChannelTimer () {
      const index = timerQueue.findIndex(item => item.delay === 2000)
      const timer = timerQueue[index]
      assert.ok(timer)
      timerQueue.splice(index, 1)
      await timer.fn()
    }
  }
}

test('monitor is opt-in and accepts only its documented intervals', () => {
  assert.equal(intervalMinutes(undefined), 0)
  assert.equal(intervalMinutes('0'), 0)
  assert.equal(intervalMinutes('15'), 15)
  assert.equal(intervalMinutes('unexpected'), 0)
})

test('monitor status records completed checks, queued jobs, failures, and disabled state without profile data', async () => {
  const f = fixture()
  assert.equal((await f.monitor.status()).enabled, false)
  await f.monitor.start()
  assert.equal((await f.monitor.status()).lastSuccess, null)
  assert.equal((await f.monitor.status()).overdue, false)

  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 2, description: 'See https://example.org/private?token=secret',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  await f.monitor.sweep()
  const afterSuccess = await f.monitor.status()
  assert.deepEqual(afterSuccess.lastSuccess, {
    at: '2026-12-03T10:02:00.000Z', accountsChecked: 1, channelsChecked: 0,
    accountBacklog: false, channelBacklog: false
  })
  assert.equal(afterSuccess.lastEmailJobQueuedAt, '2026-12-03T10:02:00.000Z')
  assert.equal(afterSuccess.emailConfigured, true)
  assert.equal(afterSuccess.emailInvalid, false)
  assert.equal(afterSuccess.lastError, null)
  assert.equal(afterSuccess.overdue, false)

  f.setFailScan(true)
  f.setNow('2026-12-03T10:05:00.000Z')
  await f.monitor.sweep()
  const afterFailure = await f.monitor.status()
  assert.deepEqual(afterFailure.lastSuccess, afterSuccess.lastSuccess)
  assert.deepEqual(afterFailure.lastError, { at: '2026-12-03T10:05:00.000Z', name: 'Error' })
  assert.equal(afterFailure.overdue, false)
  assert.ok(!JSON.stringify({ status: afterFailure, logs: f.logs }).includes('secret'))
  assert.ok(!JSON.stringify(afterFailure).includes('reviewer@example.org'))

  f.setFailScan(false)
  f.setNow('2026-12-03T10:07:00.000Z')
  await f.monitor.sweep()
  assert.equal((await f.monitor.status()).lastSuccess.at, '2026-12-03T10:07:00.000Z')

  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  assert.equal((await f.monitor.status()).enabled, false)
  f.monitor.stop()
})

test('overdue warning follows the current activation and survives a restart', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:10:00.000Z')
  assert.equal((await f.monitor.status()).overdue, false)
  f.setNow('2026-12-03T10:10:00.001Z')
  assert.equal((await f.monitor.status()).overdue, true)

  await f.monitor.sweep()
  assert.equal((await f.monitor.status()).overdue, false)
  f.setNow('2026-12-03T10:20:00.001Z')
  assert.equal((await f.monitor.status()).overdue, false)
  f.setNow('2026-12-03T10:20:00.002Z')
  assert.equal((await f.monitor.status()).overdue, true)
  f.monitor.stop()

  const restarted = fixture({ saved: f.saved, initialNow: '2026-12-03T10:20:00.002Z' })
  await restarted.monitor.start()
  assert.equal((await restarted.monitor.status()).overdue, true)
  await restarted.monitor.configure({ 'review-sweep-minutes': '0' })
  assert.equal((await restarted.monitor.status()).overdue, false)

  restarted.setNow('2026-12-03T11:00:00.000Z')
  await restarted.monitor.configure({ 'review-sweep-minutes': '5' })
  assert.equal((await restarted.monitor.status()).lastSuccess, null)
  assert.equal((await restarted.monitor.status()).overdue, false)
  restarted.setNow('2026-12-03T11:10:00.001Z')
  assert.equal((await restarted.monitor.status()).overdue, true)
  restarted.monitor.stop()
})

test('a failed check does not reset the overdue clock', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setFailScan(true)
  f.setNow('2026-12-03T10:05:00.000Z')
  await f.monitor.sweep()
  assert.equal((await f.monitor.status()).overdue, false)
  f.setNow('2026-12-03T10:10:00.001Z')
  const status = await f.monitor.status()
  assert.equal(status.overdue, true)
  assert.equal(status.lastSuccess, null)
  assert.equal(status.lastError.name, 'Error')
  f.monitor.stop()
})

test('health storage failure does not repeat an alert job', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 4, description: 'https://link.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  f.setFailHealthWrite(true)
  await f.monitor.sweep()
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.equal(f.saved.get('monitor-seen:account:4').digest, descriptionDigest('https://link.example.org'))
  assert.ok(f.logs.some(item => item.message === 'Cannot record profile alert queue time'))
  assert.ok(f.logs.some(item => item.message === 'Cannot record profile monitor check'))
  f.monitor.stop()
})

test('a second transport failure retries only that transport, not an accepted email', async () => {
  const notices = []
  let fail = true
  const f = fixture({ alertTransports: [ {
    name: 'telegram', destination: async () => 'moderators',
    send: async finding => {
      if (fail) throw new Error('Private transport failure')
      notices.push(finding)
    }
  } ] })
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 41, description: 'https://link.example.org/private?token=secret',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.equal(notices.length, 0)
  assert.deepEqual(f.saved.get('monitor-seen:account:41').deliveries,
    { email: 'accepted', telegram: 'pending' })

  fail = false
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.equal(notices.length, 1)
  assert.deepEqual(f.saved.get('monitor-seen:account:41').deliveries,
    { email: 'accepted', telegram: 'accepted' })
  assert.ok(!JSON.stringify({ notices, logs: f.logs }).includes('secret'))
  assert.ok(!JSON.stringify(f.logs).includes('Private transport failure'))
  f.monitor.stop()
})

test('email failure leaves another accepted transport alone on retry', async () => {
  const notices = []
  const f = fixture({ alertTransports: [ {
    name: 'telegram', destination: async () => 'moderators',
    send: async finding => { notices.push(finding) }
  } ] })
  f.setFailEmail(true)
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 42, description: 'https://link.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  assert.equal(notices.length, 1)
  assert.deepEqual(f.saved.get('monitor-seen:account:42').deliveries,
    { email: 'pending', telegram: 'accepted' })

  f.setFailEmail(false)
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.equal(notices.length, 1)
  assert.deepEqual(f.saved.get('monitor-seen:account:42').deliveries,
    { email: 'accepted', telegram: 'accepted' })
  f.monitor.stop()
})

test('a review decision made after email prevents a later transport alert', async () => {
  const notices = []
  const f = fixture({ alertTransports: [ {
    name: 'telegram', destination: async () => 'moderators',
    send: async finding => { notices.push(finding) }
  } ] })
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  const description = 'https://link.example.org'
  f.records.account.push({
    id: 44, description, updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  f.setBeforeEmailJob(() => {
    f.saved.set(reviewKey('account', 44), { status: 'approved', digest: descriptionDigest(description) })
  })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.equal(notices.length, 0)
  assert.deepEqual(f.saved.get('monitor-seen:account:44').deliveries,
    { email: 'accepted', telegram: 'skipped' })
  f.monitor.stop()
})

test('an uncertain transport outcome is recorded without an automatic retry', async () => {
  let attempts = 0
  const f = fixture({ alertTransports: [ {
    name: 'telegram', destination: async () => 'moderators',
    send: async () => { attempts++; return 'unknown' }
  } ] })
  f.setAlertEmail('')
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 43, description: 'https://link.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  await f.monitor.sweep()
  await f.monitor.sweep()
  assert.equal(attempts, 1)
  assert.equal(f.jobs.length, 0)
  assert.deepEqual(f.saved.get('monitor-seen:account:43').deliveries,
    { email: 'skipped', telegram: 'unknown' })
  assert.ok(f.logs.some(item => item.message === 'Profile alert outcome unknown' && item.fields.transport === 'telegram'))
  f.monitor.stop()
})

test('a queued transport outcome is completed for only the current field digest', async () => {
  const f = fixture({ alertTransports: [ {
    name: 'telegram', destination: async () => 'moderators', send: async () => 'queued'
  } ] })
  f.setAlertEmail('')
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  const description = 'https://link.example.org'
  f.records.account.push({
    id: 45, description, updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  await f.monitor.sweep()
  const digest = descriptionDigest(description)
  assert.deepEqual(f.saved.get('monitor-seen:account:45').deliveries,
    { email: 'skipped', telegram: 'queued' })
  await f.monitor.completeDelivery({ kind: 'account', id: 45, field: 'description', digest }, 'accepted')
  assert.equal(f.saved.get('monitor-seen:account:45').deliveries.telegram, 'accepted')
  f.saved.set(reviewKey('account', 45), { status: 'approved', digest })
  assert.equal(await f.monitor.currentPendingFinding({ kind: 'account', id: 45, field: 'description', digest }), false)
  await f.monitor.completeDelivery({ kind: 'account', id: 45, field: 'description', digest: 'b'.repeat(64) }, 'unknown')
  assert.equal(f.saved.get('monitor-seen:account:45').deliveries.telegram, 'accepted')
  f.monitor.stop()
})

test('test email uses only the configured address and has a separate cooldown', async () => {
  const f = fixture()
  f.setAlertEmail('')
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 400)
  assert.equal(f.jobs.length, 0)
  f.setAlertEmail('reviewer@example.org')

  const first = f.monitor.sendTestEmail()
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 429)
  const queued = await first
  assert.equal(queued.statusCode, 200)
  assert.equal(f.jobs.length, 1)
  assert.equal(f.jobs[0].to.email, 'reviewer@example.org')
  assert.match(f.jobs[0].subject, /test email/)
  assert.ok(!f.jobs[0].text.includes('profile #'))
  assert.equal(f.saved.has('monitor-health:email'), false)
  assert.equal((await f.monitor.status()).lastTestEmailJobQueuedAt, queued.queuedAt)
  assert.equal((await f.monitor.status()).nextTestEmailAllowedAt, queued.retryAt)
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 429)
  assert.equal(f.jobs.length, 1)

  f.setNow('2026-12-03T10:05:00.000Z')
  assert.equal((await f.monitor.status()).nextTestEmailAllowedAt, null)
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 200)
  assert.equal(f.jobs.length, 2)
  assert.ok(!JSON.stringify({ saved: [...f.saved], logs: f.logs }).includes('reviewer@example.org'))
  f.monitor.stop()
})

test('test email storage and mail failures do not cause repeated sends', async () => {
  const f = fixture()
  f.setAlertEmail('invalid-address')
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 400)

  f.setAlertEmail('reviewer@example.org')
  f.setFailHealthWrite(true)
  await assert.rejects(f.monitor.sendTestEmail())
  assert.equal(f.jobs.length, 0)

  f.setFailHealthWrite(false)
  f.setFailEmail(true)
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 503)
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 429)
  assert.equal(f.jobs.length, 0)
  assert.ok(f.logs.some(item => item.message === 'Cannot queue profile review test email'))

  f.setNow('2026-12-03T10:05:00.000Z')
  f.setFailEmail(false)
  f.setFailTestFinalWrite(true)
  const queued = await f.monitor.sendTestEmail()
  assert.equal(queued.statusCode, 200)
  assert.equal(queued.trackingUnavailable, true)
  assert.equal(f.jobs.length, 1)
  assert.equal((await f.monitor.sendTestEmail()).statusCode, 429)
  assert.ok(f.logs.some(item => item.message === 'Cannot record profile test email queue time'))
  assert.ok(!JSON.stringify(f.logs).includes('reviewer@example.org'))
  assert.ok(!JSON.stringify(f.logs).includes('Sample private mail failure'))
  f.monitor.stop()
})

test('bounded sweep alerts once per changed description and does not alert for old or staff profiles', async () => {
  const f = fixture()
  f.records.account.push({ id: 1, description: 'Old https://old.example.org', updatedAt: '2026-12-02T10:00:00.000Z', role: 2 })
  await f.monitor.start()
  assert.equal(f.saved.get('monitor-cursor:account').activatedAt, '2026-12-03T10:00:00.000Z')
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)

  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({ id: 2, description: 'See https://new.example.org/private?token=secret', updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  f.records.account.push({ id: 3, description: 'See https://staff.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 0 })
  f.records.channel.push({ id: 4, description: 'Contact sales@example.org', updatedAt: '2026-12-03T10:01:30.000Z', role: 2 })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 2)
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 2)
  assert.deepEqual(f.saved.get('monitor-seen:account:2').deliveries, { email: 'accepted' })
  assert.equal(f.jobs[0].to.email, 'reviewer@example.org')
  assert.equal(f.jobs[0].action.url,
    `https://peertube.example.org/my-account/p/profile-link-review?kind=account&id=2&digest=${descriptionDigest(f.records.account[1].description)}`)
  assert.equal(f.jobs[1].action.url,
    `https://peertube.example.org/my-account/p/profile-link-review?kind=channel&id=4&digest=${descriptionDigest(f.records.channel[0].description)}`)
  assert.ok(!JSON.stringify({ jobs: f.jobs, logs: f.logs }).includes('secret'))
  assert.ok(!JSON.stringify({ jobs: f.jobs, logs: f.logs }).includes('new.example.org'))
  f.monitor.stop()
})

test('channel Support text gets a separate focused alert and approval marker', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  const row = { id: 50, description: 'Ordinary channel videos.', support: 'Fund videos at https://fund.example/private?token=secret',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2 }
  f.records.channel.push(row)
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.equal(f.jobs[0].subject, 'PeerTube channel Support text needs review')
  assert.equal(f.jobs[0].action.url,
    `https://peertube.example.org/my-account/p/profile-link-review?kind=channel&id=50&field=support&digest=${descriptionDigest(row.support)}`)
  assert.equal(f.saved.get('monitor-seen:channel-support:50').digest, descriptionDigest(row.support))
  assert.equal(f.saved.has('monitor-seen:channel:50'), false)
  assert.ok(!JSON.stringify({ jobs: f.jobs, logs: f.logs }).includes('secret'))
  f.saved.set(reviewKey('channel', 50, 'support'), { status: 'approved', digest: descriptionDigest(row.support) })
  row.support = 'Updated: https://fund.example/other'
  row.updatedAt = '2026-12-03T10:03:00.000Z'
  f.setNow('2026-12-03T10:04:00.000Z')
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 2, 'An approval expires when Support text changes')
  f.monitor.stop()
})

test('a sweep does not email a description changed or removed after its page was read', async () => {
  for (const kind of [ 'account', 'channel' ]) {
    const f = fixture()
    await f.monitor.start()
    f.setNow('2026-12-03T10:02:00.000Z')
    f.records[kind].push({
      id: 21, description: 'https://stale.example.org/private?token=secret',
      updatedAt: '2026-12-03T10:01:00.000Z', role: 2
    })
    f.setAfterScan(scannedKind => {
      if (scannedKind !== kind) return false
      f.records[kind][0].description = kind === 'channel' ? '' : 'Updated ordinary description'
      f.records[kind][0].updatedAt = '2026-12-03T10:01:30.000Z'
    })
    await f.monitor.sweep()
    assert.equal(f.jobs.length, 0, kind)
    assert.equal(f.saved.has(`monitor-seen:${kind}:21`), false, kind)
    assert.ok(f.logs.some(item => item.message === 'Profile review alert skipped after finding became stale'))
    assert.ok(!JSON.stringify(f.logs).includes('secret'))
    f.monitor.stop()
  }
})

test('disabling and re-enabling checks cancels a page from the previous activation', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 27, description: 'https://old-activation.example.org',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  f.setAfterScan(async kind => {
    if (kind !== 'account') return false
    await f.monitor.configure({ 'review-sweep-minutes': '0' })
    await f.monitor.configure({ 'review-sweep-minutes': '5' })
  })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  assert.equal(f.saved.has('monitor-seen:account:27'), false)
  assert.equal((await f.monitor.status()).lastSuccess, null)
  assert.equal(f.saved.get('monitor-cursor:account').activatedAt, '2026-12-03T10:02:00.000Z')
  assert.ok(f.logs.some(item => item.message === 'Profile review monitor sweep stopped' &&
    item.fields.reason === 'reactivated'))
  f.monitor.stop()
})

test('turning checks off while a finding is rechecked prevents its email', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 28, description: 'https://in-flight.example.org',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  let enteredLookup
  let releaseLookup
  const entered = new Promise(resolve => { enteredLookup = resolve })
  const blocked = new Promise(resolve => { releaseLookup = resolve })
  f.setBeforeById(async () => { enteredLookup(); await blocked })
  const sweep = f.monitor.sweep()
  await entered
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  releaseLookup()
  await sweep
  assert.equal(f.jobs.length, 0)
  assert.equal(f.saved.has('monitor-seen:account:28'), false)
  assert.equal(f.saved.has('monitor-health:sweep'), false)
  f.monitor.stop()
})

test('a mail job already in progress may finish and keeps its digest after checks are disabled', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 32, description: 'https://queued-before-disable.example.org',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  let enteredJob
  let releaseJob
  const entered = new Promise(resolve => { enteredJob = resolve })
  const blocked = new Promise(resolve => { releaseJob = resolve })
  f.setBeforeEmailJob(async () => { enteredJob(); await blocked })
  const sweep = f.monitor.sweep()
  await entered
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  releaseJob()
  await sweep
  assert.equal(f.jobs.length, 1)
  assert.equal(f.saved.get('monitor-seen:account:32').digest,
    descriptionDigest('https://queued-before-disable.example.org'))
  assert.equal(f.saved.has('monitor-health:sweep'), false)
  f.monitor.stop()
})

test('unregistering stops an already loaded sweep page', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 29, description: 'https://unregistered.example.org',
    updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  f.setAfterScan(kind => { if (kind === 'account') f.monitor.stop() })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  assert.equal(f.saved.has('monitor-seen:account:29'), false)
  assert.equal(f.saved.has('monitor-health:sweep'), false)
})

test('a channel check from an earlier activation cannot alert after checks are re-enabled', async () => {
  const f = fixture()
  await f.monitor.start()
  const description = 'https://old-channel-event.example.org'
  f.records.channel.push({ id: 30, description, updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  assert.equal(f.monitor.scheduleChannel({ id: 30, description }), true)
  const oldTimer = f.timerQueue.find(timer => timer.delay === 2000)
  assert.ok(oldTimer)
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  assert.equal(f.timerQueue.some(timer => timer.delay === 2000), false)
  await f.monitor.configure({ 'review-sweep-minutes': '5' })
  await oldTimer.fn()
  assert.equal(f.jobs.length, 0)
  assert.equal(f.saved.has('monitor-seen:channel:30'), false)
  f.monitor.stop()
})

test('rapid edits to one channel share a delayed check and alert on its committed description', async () => {
  const f = fixture()
  await f.monitor.start()
  const old = 'https://first.example.org'
  const current = 'https://final.example.org'
  f.records.channel.push({ id: 33, description: current, updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  let lookups = 0
  f.setBeforeById(async kind => { if (kind === 'channel') lookups++ })
  assert.equal(f.monitor.scheduleChannel({ id: 33, description: old }), true)
  assert.equal(f.monitor.scheduleChannel({ id: 33, description: current }), true)
  assert.equal(f.monitor.scheduleChannel({ id: 33, description: current }), true)
  assert.equal(f.timerQueue.filter(timer => timer.delay === 2000).length, 1)
  await f.fireChannelTimer()
  assert.equal(f.jobs.length, 1)
  assert.equal(lookups, 2, 'one committed-text check and one final mail recheck')
  assert.equal(f.saved.get('monitor-seen:channel:33').digest, descriptionDigest(current))
  f.monitor.stop()
})

test('a channel hook retries a not-yet-committed description without alerting stale text', async () => {
  const f = fixture()
  await f.monitor.start()
  const old = 'https://old.example.org'
  const current = 'https://committed.example.org'
  f.records.channel.push({ id: 34, description: old, updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  assert.equal(f.monitor.scheduleChannel({ id: 34, description: current }), true)
  await f.fireChannelTimer()
  assert.equal(f.jobs.length, 0)
  assert.equal(f.timerQueue.filter(timer => timer.delay === 2000).length, 1)
  f.records.channel[0].description = current
  await f.fireChannelTimer()
  assert.equal(f.jobs.length, 1)
  assert.equal(f.saved.get('monitor-seen:channel:34').digest, descriptionDigest(current))
  assert.equal(f.timerQueue.filter(timer => timer.delay === 2000).length, 0)
  f.monitor.stop()
})

test('a confirmed channel deletion cancels its pending committed-text check', async () => {
  const f = fixture()
  await f.monitor.start()
  assert.equal(f.monitor.scheduleChannel({ id: 35, description: 'https://deleted.example.org' }), true)
  const timer = f.timerQueue.find(item => item.delay === 2000)
  await f.monitor.forgetDeletedSubject('channel', 35)
  assert.equal(f.timerQueue.some(item => item.delay === 2000), false)
  await timer.fn()
  assert.equal(f.jobs.length, 0)
  f.monitor.stop()
})

test('a channel event surge is capped and excess work waits for the scheduled scan', async () => {
  const f = fixture()
  await f.monitor.start()
  for (let id = 1; id <= 1000; id++) {
    assert.equal(f.monitor.scheduleChannel({ id, description: 'https://burst.example.org' }), true)
  }
  assert.equal(f.monitor.scheduleChannel({ id: 1001, description: 'https://burst.example.org' }), false)
  assert.equal(f.monitor.scheduleChannel({ id: 1002, description: 'https://burst.example.org' }), false)
  assert.equal(f.timerQueue.filter(timer => timer.delay === 2000).length, 1000)
  assert.equal(f.logs.filter(item => item.message ===
    'Channel review hook capacity reached; scheduled scan will catch later edits').length, 1)
  f.monitor.stop()
  assert.equal(f.timerQueue.filter(timer => timer.delay === 2000).length, 0)
})

test('a queued sweep timer from an earlier activation cannot start a new check', async () => {
  const f = fixture()
  await f.monitor.start()
  const oldTimer = f.timerQueue.find(timer => timer.delay === 5 * 60 * 1000)
  assert.ok(oldTimer)
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  f.setNow('2026-12-03T10:02:00.000Z')
  await f.monitor.configure({ 'review-sweep-minutes': '5' })
  await oldTimer.fn()
  assert.equal(f.saved.has('monitor-health:sweep'), false)
  assert.equal(f.timerQueue.filter(timer => timer.delay === 5 * 60 * 1000).length, 1)
  f.monitor.stop()
})

test('a pending enable cannot override a later disable', async () => {
  const f = fixture()
  await f.monitor.start()
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  let enteredBaseline
  let releaseBaseline
  const entered = new Promise(resolve => { enteredBaseline = resolve })
  const blocked = new Promise(resolve => { releaseBaseline = resolve })
  f.setBeforeDatabaseNow(async () => { enteredBaseline(); await blocked })
  const enabling = f.monitor.configure({ 'review-sweep-minutes': '5' })
  await entered
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  releaseBaseline()
  await enabling
  assert.equal((await f.monitor.status()).enabled, false)
  assert.equal(f.timerQueue.some(timer => timer.delay === 5 * 60 * 1000), false)
  f.monitor.stop()
})

test('a canceled cursor write cannot overwrite a new activation baseline', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 31, description: 'Ordinary profile', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  let enteredStore
  let releaseStore
  const entered = new Promise(resolve => { enteredStore = resolve })
  const blocked = new Promise(resolve => { releaseStore = resolve })
  let held = false
  f.setBeforeCursorStore(async key => {
    if (key !== 'monitor-cursor:account' || held) return
    held = true
    enteredStore()
    await blocked
  })
  const oldSweep = f.monitor.sweep()
  await entered
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  const reenable = f.monitor.configure({ 'review-sweep-minutes': '5' })
  releaseStore()
  await Promise.all([ oldSweep, reenable ])
  assert.equal(f.saved.get('monitor-cursor:account').activatedAt, '2026-12-03T10:02:00.000Z')
  assert.equal(f.saved.get('monitor-cursor:channel').activatedAt, '2026-12-03T10:02:00.000Z')
  assert.equal(f.saved.has('monitor-health:sweep'), false)
  f.monitor.stop()
})

test('a deleted subject from an already-loaded sweep page does not recreate its alert marker', async () => {
  const f = fixture()
  f.setAlertEmail('')
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 25, description: 'https://deleted.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  let forgetting
  f.setAfterScan(kind => {
    if (kind !== 'account') return false
    f.records.account.length = 0
    forgetting = f.monitor.forgetDeletedSubject('account', 25)
  })
  await f.monitor.sweep()
  await forgetting
  assert.equal(f.saved.has('monitor-seen:account:25'), false)
  assert.equal(f.jobs.length, 0)
  f.monitor.stop()
})

test('deletion cleanup waits for an active observation before removing its alert marker', async () => {
  const f = fixture()
  f.setAlertEmail('')
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 26, description: 'https://deleted.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  let enteredStore
  let releaseStore
  const entered = new Promise(resolve => { enteredStore = resolve })
  const blocked = new Promise(resolve => { releaseStore = resolve })
  f.setBeforeStoreSeen(async () => { enteredStore(); await blocked })
  const sweep = f.monitor.sweep()
  await entered
  let cleanupFinished = false
  const cleanup = f.monitor.forgetDeletedSubject('account', 26).then(() => {
    f.saved.delete('monitor-seen:account:26')
    cleanupFinished = true
  })
  await Promise.resolve()
  assert.equal(cleanupFinished, false)
  releaseStore()
  await Promise.all([ sweep, cleanup ])
  assert.equal(f.saved.has('monitor-seen:account:26'), false)
  f.monitor.stop()
})

test('a sweep does not email a profile whose owner became staff after its page was read', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 22, description: 'https://staff.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  f.setAfterScan(kind => { if (kind === 'account') f.records.account[0].role = 0 })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  assert.equal(f.saved.has('monitor-seen:account:22'), false)
  f.monitor.stop()
})

test('a later sweep can alert on the replacement for a skipped stale finding', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 23, description: 'https://old.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  const replacement = 'https://new.example.org'
  f.setAfterScan(kind => {
    if (kind !== 'account') return false
    f.records.account[0].description = replacement
    f.records.account[0].updatedAt = '2026-12-03T10:01:30.000Z'
  })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  f.setNow('2026-12-03T10:03:00.000Z')
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  assert.ok(f.jobs[0].action.url.endsWith(descriptionDigest(replacement)))
  assert.equal(f.saved.get('monitor-seen:account:23').digest, descriptionDigest(replacement))
  f.monitor.stop()
})

test('channel hook checks the committed text, and approved descriptions do not alert', async () => {
  const f = fixture()
  await f.monitor.start()
  f.records.channel.push({ id: 7, description: 'Ordinary text', updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  f.monitor.scheduleChannel({ id: 7, description: 'https://rolled-back.example.org' })
  await f.fireChannelTimer()
  assert.equal(f.jobs.length, 0)

  const description = 'https://approved.example.org'
  f.records.channel[0].description = description
  f.saved.set(reviewKey('channel', 7), { status: 'approved', digest: descriptionDigest(description) })
  f.monitor.scheduleChannel({ id: 7, description })
  await f.fireChannelTimer()
  assert.equal(f.jobs.length, 0)
  f.monitor.stop()
})

test('channel-hook failure appears in monitor status', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setFailScan(true)
  f.monitor.scheduleChannel({ id: 7, description: 'https://example.org' })
  await f.fireChannelTimer()
  assert.deepEqual((await f.monitor.status()).lastError, { at: '2026-12-03T10:00:00.000Z', name: 'Error' })
  assert.equal(f.jobs.length, 0)
  f.monitor.stop()
})

test('invalid alert address is skipped without leaking it to logs', async () => {
  const f = fixture()
  f.setAlertEmail('private-invalid-value')
  await f.monitor.start()
  assert.equal((await f.monitor.status()).emailInvalid, true)
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({ id: 5, description: 'https://link.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  assert.ok(!JSON.stringify(f.logs).includes('private-invalid-value'))
  f.monitor.stop()
})

test('adding an alert address does not replay findings checked without email', async () => {
  const f = fixture()
  f.setAlertEmail('')
  await f.monitor.start()
  f.setNow('2026-12-03T10:02:00.000Z')
  f.records.account.push({
    id: 9, description: 'https://first.example.org', updatedAt: '2026-12-03T10:01:00.000Z', role: 2
  })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  assert.equal(f.saved.get('monitor-seen:account:9').digest, descriptionDigest(f.records.account[0].description))
  assert.deepEqual(f.saved.get('monitor-seen:account:9').deliveries, { email: 'skipped' })

  f.setAlertEmail('reviewer@example.org')
  await f.monitor.configure({ 'review-sweep-minutes': '5' })
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)

  f.setNow('2026-12-03T10:04:00.000Z')
  f.records.account[0].description = 'https://second.example.org'
  f.records.account[0].updatedAt = '2026-12-03T10:03:00.000Z'
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 1)
  f.monitor.stop()
})

test('turning monitoring off and on establishes a new baseline', async () => {
  const f = fixture()
  await f.monitor.start()
  await f.monitor.configure({ 'review-sweep-minutes': '0' })
  f.setNow('2026-12-03T11:00:00.000Z')
  f.records.account.push({ id: 8, description: 'https://link.example.org', updatedAt: '2026-12-03T10:30:00.000Z', role: 2 })
  await f.monitor.configure({ 'review-sweep-minutes': '5' })
  assert.equal(f.saved.get('monitor-cursor:account').activatedAt, '2026-12-03T11:00:00.000Z')
  await f.monitor.sweep()
  assert.equal(f.jobs.length, 0)
  f.monitor.stop()
})

test('large sweeps stop after a fixed page budget and retain their cursor', async () => {
  const f = fixture()
  await f.monitor.start()
  f.setNow('2026-12-03T10:03:00.000Z')
  for (let id = 1; id <= 1001; id++) {
    f.records.account.push({ id, description: '', updatedAt: '2026-12-03T10:01:00.000Z', role: 2 })
  }
  await f.monitor.sweep()
  assert.equal(f.saved.get('monitor-cursor:account').lastId, 1000)
  assert.equal((await f.monitor.status()).lastSuccess.accountBacklog, true)
  assert.ok(f.logs.some(item => item.message === 'Profile review monitor will resume a backlog'))
  await f.monitor.sweep()
  assert.equal(f.saved.get('monitor-cursor:account').upper, undefined)
  assert.equal(f.jobs.length, 0)
  f.monitor.stop()
})
