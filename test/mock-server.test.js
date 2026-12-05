'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const http = require('node:http')
const { handler } = require('../tools/mock-server')
const { descriptionDigest } = require('../lib/reviews')
const manifest = require('../package.json')
const clientScriptPath = manifest.clientScripts[0].script
const clientCssPath = manifest.css[0]

test('mock serves the review APIs without PeerTube or external services', async () => {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const script = await fetch(`${base}/${clientScriptPath}`).then(response => response.text())
    assert.match(script, /profileBareDomainHosts/)
    const stylesheet = await fetch(`${base}/${clientCssPath}`).then(response => response.text())
    assert.match(stylesheet, /profile-link-review-progress-label/)

    const usersResponse = await fetch(`${base}/api/v1/users?start=0&count=100`, {
      headers: { Authorization: 'Bearer mock' }
    })
    const users = await usersResponse.json()
    assert.equal(users.total, 3)
    assert.equal(users.data[1].account.name, 'seo_spammer')

    const channels = await fetch(`${base}/api/v1/video-channels`).then(response => response.json())
    assert.equal(channels.total, 3)
    assert.match(channels.data[2].support, /fund\?token=private/)

    const sessions = await fetch(`${base}/api/v1/users/2/token-sessions`, {
      headers: { Authorization: 'Bearer mock' }
    }).then(response => response.json())
    assert.equal(sessions.data[0].lastActivityIP, '203.0.113.21')

    const unauthorized = await fetch(`${base}/api/v1/users`)
    assert.equal(unauthorized.status, 401)

    const reviewPath = `${base}/plugins/profile-link-review/${manifest.version}/router/review`
    const digest = descriptionDigest(users.data[1].account.description)
    const auth = { Authorization: 'Bearer mock', 'Content-Type': 'application/json' }
    const monitor = await fetch(`${reviewPath}/monitor-status`, {
      method: 'POST', headers: auth, body: '{}'
    }).then(response => response.json())
    assert.equal(monitor.enabled, true)
    assert.equal(monitor.lastSuccess.accountsChecked, 3)
    const monitorUnauthenticated = await fetch(`${reviewPath}/monitor-status`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    })
    assert.equal(monitorUnauthenticated.status, 401)
    const focused = await fetch(`${reviewPath}/subject`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'channel', id: 2 })
    }).then(response => response.json())
    assert.deepEqual(focused.item, {
      kind: 'channel', id: 2, handle: 'seo_channel', description: channels.data[1].description, userId: 2
    })
    const supportFocused = await fetch(`${reviewPath}/subject`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'channel', id: 3, field: 'support' })
    }).then(response => response.json())
    assert.equal(supportFocused.item.description, channels.data[2].support)
    const staffFocused = await fetch(`${reviewPath}/subject`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'account', id: 11 })
    })
    assert.equal(staffFocused.status, 403)
    const unauthenticatedFocused = await fetch(`${reviewPath}/subject`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'account', id: 22 })
    })
    assert.equal(unauthenticatedFocused.status, 401)
    const activity = await fetch(`${reviewPath}/activity`, {
      method: 'POST', headers: auth, body: JSON.stringify({ userIds: [ 2, 3, 2 ] })
    }).then(response => response.json())
    assert.deepEqual(activity.data, [
      { userId: 2, videosCount: 0, commentsCount: 0 },
      { userId: 3, videosCount: 4, commentsCount: 12 }
    ])
    const badActivity = await fetch(`${reviewPath}/activity`, {
      method: 'POST', headers: auth, body: JSON.stringify({ userIds: [ -1 ] })
    })
    assert.equal(badActivity.status, 400)
    const item = { kind: 'account', id: 22, digest }
    const statusBefore = await fetch(`${reviewPath}/status`, {
      method: 'POST', headers: auth, body: JSON.stringify({ items: [ item ] })
    }).then(response => response.json())
    assert.equal(statusBefore.data[0].status, 'pending')

    const approval = await fetch(`${reviewPath}/approve`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'account', id: 22, expectedDigest: digest })
    })
    assert.equal(approval.status, 200)
    const statusAfter = await fetch(`${reviewPath}/status`, {
      method: 'POST', headers: auth, body: JSON.stringify({ items: [ item ] })
    }).then(response => response.json())
    assert.equal(statusAfter.data[0].status, 'approved')

    const channelReport = { kind: 'channel', id: 2, expectedDigest: descriptionDigest(channels.data[1].description) }
    const report = await fetch(`${reviewPath}/report`, {
      method: 'POST', headers: auth, body: JSON.stringify(channelReport)
    }).then(response => response.json())
    assert.equal(report.alreadyReported, false)
    assert.ok(Number.isSafeInteger(report.reportId))
    const duplicate = await fetch(`${reviewPath}/report`, {
      method: 'POST', headers: auth, body: JSON.stringify(channelReport)
    }).then(response => response.json())
    assert.deepEqual(duplicate, { reportId: report.reportId, alreadyReported: true })
    const channelStatus = await fetch(`${reviewPath}/status`, {
      method: 'POST', headers: auth, body: JSON.stringify({ items: [ { kind: 'channel', id: 2, digest: channelReport.expectedDigest } ] })
    }).then(response => response.json())
    assert.equal(channelStatus.data[0].reportId, report.reportId)

    const supportReport = { kind: 'channel', id: 3, field: 'support', expectedDigest: descriptionDigest(channels.data[2].support) }
    const supportSent = await fetch(`${reviewPath}/report`, {
      method: 'POST', headers: auth, body: JSON.stringify(supportReport)
    }).then(response => response.json())
    assert.ok(Number.isSafeInteger(supportSent.reportId))
    assert.notEqual(supportSent.reportId, report.reportId)
    const supportStatus = await fetch(`${reviewPath}/status`, {
      method: 'POST', headers: auth, body: JSON.stringify({ items: [ { kind: 'channel', id: 3, field: 'support', digest: supportReport.expectedDigest } ] })
    }).then(response => response.json())
    assert.equal(supportStatus.data[0].reportId, supportSent.reportId)

    const noAuth = await fetch(`${reviewPath}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'account', id: 22, expectedDigest: digest })
    })
    assert.equal(noAuth.status, 401)

    const prose = { kind: 'account', id: 33, digest: descriptionDigest(users.data[2].account.description) }
    const flag = await fetch(`${reviewPath}/flag`, {
      method: 'POST', headers: auth, body: JSON.stringify({ ...prose, expectedDigest: prose.digest })
    }).then(response => response.json())
    assert.equal(flag.status, 'flagged')
    const flagged = await fetch(`${reviewPath}/status`, {
      method: 'POST', headers: auth, body: JSON.stringify({ items: [ prose ] })
    }).then(response => response.json())
    assert.equal(flagged.data[0].status, 'flagged')
    const clear = await fetch(`${reviewPath}/clear`, {
      method: 'POST', headers: auth, body: JSON.stringify({ ...prose, expectedDigest: prose.digest })
    }).then(response => response.json())
    assert.equal(clear.status, 'pending')
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
