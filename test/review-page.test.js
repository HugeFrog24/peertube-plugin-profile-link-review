'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { descriptionDigest } = require('../lib/reviews')
const clientScriptPath = require('../package.json').clientScripts[0].script

class Element {
  constructor (tag) {
    this.tag = tag
    this.children = []
    this.listeners = {}
    this.textContent = ''
    this.classList = { add: () => {} }
  }
  append (...children) { this.children.push(...children) }
  replaceChildren (...children) { this.children = children }
  setAttribute (name, value) { this[name] = value }
  removeAttribute (name) { delete this[name] }
  addEventListener (name, handler) { this.listeners[name] = handler }
  fire (name) { return this.listeners[name]() }
}

function all (element, tag) {
  return [ ...(element.tag === tag ? [ element ] : []), ...element.children.flatMap(child => child instanceof Element ? all(child, tag) : []) ]
}

const sampleMonitorStatus = {
  enabled: true, intervalMinutes: 15, running: false, overdue: false,
  emailConfigured: true, emailInvalid: false,
  lastSuccess: {
    at: '2026-12-03T10:00:00.000Z', accountsChecked: 3, channelsChecked: 2,
    accountBacklog: false, channelBacklog: false
  },
  lastError: null,
  lastEmailJobQueuedAt: '2026-12-03T09:30:00.000Z',
  lastTestEmailJobQueuedAt: null,
  nextTestEmailAllowedAt: null
}

test('session lookup selects last activity across the available native API pages', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const { latestActiveSession } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const paths = []
  const result = await latestActiveSession(12, async path => {
    paths.push(path)
    if (path.includes('start=0')) return {
      total: 101,
      data: Array.from({ length: 100 }, () => ({ lastActivityDate: '2026-01-02T00:00:00Z' }))
    }
    return { total: 101, data: [ { lastActivityDate: '2026-01-05T00:00:00Z', lastActivityIP: '192.0.2.21' } ] }
  })
  assert.deepEqual(paths.map(path => new URL(path, 'https://example.test').searchParams.get('start')), [ '0', '100' ])
  assert.equal(result.session.lastActivityIP, '192.0.2.21')
  assert.equal(result.inspected, 101)
  assert.equal(result.total, 101)
  await assert.rejects(latestActiveSession(0, async () => ({})), /Invalid user reference/)
  await assert.rejects(latestActiveSession(12, async () => null), /Unexpected token sessions response/)
})

test('native PeerTube settings reveal only the enabled delivery fields', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const { isAlertSettingHidden } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const hidden = (name, formValues) => isAlertSettingHidden({ setting: { name }, formValues })
  assert.equal(hidden('review-alert-email', { 'review-email-enabled': false }), true)
  assert.equal(hidden('review-alert-email', { 'review-email-enabled': true }), false)
  assert.equal(hidden('review-telegram-bot-token', { 'review-telegram-enabled': false }), true)
  assert.equal(hidden('review-telegram-chat-id', { 'review-telegram-enabled': true }), false)
  assert.equal(hidden('review-sweep-minutes', {}), false)
  assert.equal(hidden('review-email-enabled', {}), false)
})

test('monitor panel shows a failed check and refreshes without exposing an address', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  globalThis.document = { createElement: tag => new Element(tag), createTextNode: text => text }
  let state = {
    ...sampleMonitorStatus, emailConfigured: false, emailInvalid: true, lastEmailJobQueuedAt: null,
    lastSuccess: { ...sampleMonitorStatus.lastSuccess, accountBacklog: true },
    lastError: { at: '2026-12-03T11:00:00.000Z', name: 'SequelizeDatabaseError' }
  }
  const testEmailRequests = []
  const testTelegramRequests = []
  let monitorStatusRequests = 0
  let failTestEmail = false
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/review/test-telegram')) {
      testTelegramRequests.push(JSON.parse(options.body))
      const acceptedAt = '2026-12-03T11:06:00.000Z'
      state = { ...state, telegram: { ...state.telegram, lastTestAcceptedAt: acceptedAt,
        nextTestAllowedAt: '2026-12-03T11:11:00.000Z' } }
      return { ok: true, json: async () => ({ acceptedAt }) }
    }
    if (url.endsWith('/review/test-email')) {
      testEmailRequests.push(JSON.parse(options.body))
      if (failTestEmail) return { ok: false, status: 503,
        json: async () => ({ error: 'PeerTube could not queue the test email.' }) }
      const queuedAt = '2026-12-03T11:05:00.000Z'
      const retryAt = '2026-12-03T11:10:00.000Z'
      state = { ...state, lastTestEmailJobQueuedAt: queuedAt, nextTestEmailAllowedAt: retryAt }
      return { ok: true, json: async () => ({ queuedAt, retryAt }) }
    }
    if (url.endsWith('/review/monitor-status')) monitorStatusRequests++
    return { ok: true, json: async () => state }
  }

  try {
    let route
    client.register({
      registerClientRoute: value => { route = value },
      peertubeHelpers: {
        getUser: () => ({ role: 0 }),
        getAuthHeader: () => ({ Authorization: 'test' }),
        getBaseRouterRoute: () => '/plugins/profile-link-review/0.1.0/router'
      }
    })
    const root = new Element('root')
    route.onMount({ rootEl: root })
    await delay(0)
    assert.ok(JSON.stringify(root).includes('A monitor error was recorded'))
    assert.ok(JSON.stringify(root).includes('Backlog: accounts'))
    assert.ok(JSON.stringify(root).includes('SequelizeDatabaseError'))
    assert.ok(JSON.stringify(root).includes('Email alerts: address invalid; check plugin settings'))
    assert.ok(JSON.stringify(root).includes('Correct the alert address'))
    assert.ok(!JSON.stringify(root).includes('private@example.org'))
    assert.equal(all(root, 'a').find(link => link.textContent === 'Configure alerts').href,
      '/admin/settings/plugins/show/peertube-plugin-profile-link-review')
    assert.ok(root.children.findIndex(item => item.className === 'profile-link-review-controls') <
      root.children.findIndex(item => item.className === 'profile-link-review-monitor'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test email').disabled, true)

    state = { ...state, overdue: true }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('Checks are overdue and a monitor error was recorded'))
    assert.ok(JSON.stringify(root).includes('data-state":"overdue'))

    state = { ...sampleMonitorStatus, overdue: true, running: true, lastSuccess: null }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('A check is running, but no check has completed'))

    state = { ...sampleMonitorStatus, overdue: true, lastSuccess: null }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('no check completed in over two intervals'))

    state = sampleMonitorStatus
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('Checking changed profiles every 15 minutes.'))
    assert.ok(!JSON.stringify(root).includes('A monitor error was recorded'))
    assert.ok(JSON.stringify(root).includes('data-state":"normal'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test email').disabled, false)

    await all(root, 'button').find(button => button.textContent === 'Send test email').fire('click')
    assert.deepEqual(testEmailRequests, [ {} ])
    assert.ok(JSON.stringify(root).includes('Test email queued. Check the configured inbox'))
    assert.ok(JSON.stringify(root).includes('Last test email job queued:'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test email').disabled, true)

    state = sampleMonitorStatus
    failTestEmail = true
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    await all(root, 'button').find(button => button.textContent === 'Send test email').fire('click')
    assert.ok(JSON.stringify(root).includes('Test email request failed: PeerTube could not queue'))

    const beforeReturn = monitorStatusRequests
    state = { ...sampleMonitorStatus, enabled: false, emailConfigured: false, lastSuccess: null }
    route.onMount({ rootEl: root })
    await delay(0)
    assert.ok(monitorStatusRequests > beforeReturn)
    assert.ok(JSON.stringify(root).includes('configure email or Telegram, test delivery, then choose a check interval'))
    assert.ok(!JSON.stringify(root).includes('No completed check yet.'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test email').disabled, true)

    state = { ...sampleMonitorStatus, enabled: true, emailConfigured: false }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('earlier findings are not sent later'))
    state = { ...sampleMonitorStatus, enabled: false }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('Test your configured alert destination first'))

    state = { ...sampleMonitorStatus, telegram: { configured: true, invalid: false, queued: 2,
      lastAcceptedAt: null, lastErrorCode: null, discarded: 0,
      lastTestAcceptedAt: null, nextTestAllowedAt: null } }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('2 alerts waiting'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test Telegram alert').disabled, false)
    await all(root, 'button').find(button => button.textContent === 'Send test Telegram alert').fire('click')
    assert.deepEqual(testTelegramRequests, [ {} ])
    assert.ok(JSON.stringify(root).includes('Telegram accepted the test alert'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test Telegram alert').disabled, true)

    state = { ...sampleMonitorStatus, emailEnabled: false, emailConfigured: false,
      telegram: { enabled: false, configured: false, invalid: false, queued: 0 } }
    await all(root, 'button').find(button => button.textContent === 'Refresh status').fire('click')
    assert.ok(JSON.stringify(root).includes('Email alerts: off.'))
    assert.ok(JSON.stringify(root).includes('Telegram alerts: off.'))
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test email').hidden, true)
    assert.equal(all(root, 'button').find(button => button.textContent === 'Send test Telegram alert').hidden, true)
  } finally {
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
  }
})

test('alert link loads one current description and warns when it changed', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  const previousLocation = globalThis.location
  const oldDigest = descriptionDigest('Old https://old.example.org')
  const currentDescription = 'Updated https://current.example.org/private?token=secret'
  const requests = []
  let approvedBody
  globalThis.location = { search: `?kind=account&id=22&digest=${oldDigest}` }
  globalThis.document = { createElement: tag => new Element(tag), createTextNode: text => text }
  globalThis.fetch = async (url, options) => {
    requests.push(url)
    const body = url.endsWith('/review/monitor-status')
      ? sampleMonitorStatus
      : url.endsWith('/review/subject')
      ? { item: { kind: 'account', id: 22, handle: 'creator', description: currentDescription, userId: 2 } }
      : url.endsWith('/review/status')
      ? { data: [ { status: 'pending', reportId: null } ] }
      : url.endsWith('/review/activity')
      ? { data: [ { userId: 2, videosCount: 1, commentsCount: 3 } ] }
      : { status: 'approved' }
    if (url.endsWith('/review/approve')) approvedBody = JSON.parse(options.body)
    return { ok: true, json: async () => body }
  }

  try {
    let route
    client.register({
      registerClientRoute: value => { route = value },
      peertubeHelpers: {
        getUser: () => ({ role: { id: 0 } }),
        getAuthHeader: () => ({ Authorization: 'test' }),
        getBaseRouterRoute: () => '/plugins/profile-link-review/0.1.0/router'
      }
    })
    const root = new Element('root')
    route.onMount({ rootEl: root })
    for (let attempt = 0; attempt < 20 && !JSON.stringify(root).includes('Description changed since this alert'); attempt++) {
      await delay(5)
    }
    assert.ok(JSON.stringify(root).includes('Reviewed text changed since this alert'))
    assert.equal(all(root, 'div').find(element => element.className === 'profile-link-review-options').hidden, true)
    assert.equal(all(root, 'tbody')[0].children.length, 1)
    assert.ok(JSON.stringify(root).includes('current.example.org'))
    assert.ok(!JSON.stringify(root).includes('token=secret'))
    assert.deepEqual(requests.map(url => url.split('?')[0]), [
      '/plugins/profile-link-review/0.1.0/router/review/monitor-status',
      '/plugins/profile-link-review/0.1.0/router/review/subject',
      '/plugins/profile-link-review/0.1.0/router/review/status',
      '/plugins/profile-link-review/0.1.0/router/review/activity'
    ])
    await all(root, 'button').find(button => button.textContent === 'Approve description').fire('click')
    assert.equal(approvedBody.expectedDigest, descriptionDigest(currentDescription))
    assert.equal(all(root, 'tbody')[0].children.length, 1)
  } finally {
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
    if (previousLocation === undefined) delete globalThis.location
    else globalThis.location = previousLocation
  }
})

test('scan hides approved descriptions but keeps reported items and alert views visible', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  globalThis.document = { createElement: tag => new Element(tag), createTextNode: text => text }
  globalThis.fetch = async (url, options) => {
    const body = url.endsWith('/review/monitor-status') ? sampleMonitorStatus
      : url.endsWith('/review/status') ? {
          data: JSON.parse(options.body).items.map(item => ({
            status: item.id === 22 || item.id === 44 ? 'approved' : 'pending',
            reportId: item.id === 44 ? 101 : null
          }))
        }
      : url.endsWith('/review/activity') ? { data: [] }
      : url.startsWith('/api/v1/users') ? {
          total: 4,
          data: [ 22, 33, 44, 55 ].map(id => ({
            id, role: 2, account: {
              id, name: `account_${id}`,
              description: id === 55 ? 'Ordinary profile.' : `https://example${id}.org`
            }
          }))
        }
      : { total: 0, data: [] }
    return { ok: true, json: async () => body }
  }

  try {
    let route
    client.register({
      registerClientRoute: value => { route = value },
      peertubeHelpers: {
        getUser: () => ({ role: 0 }),
        getAuthHeader: () => ({ Authorization: 'test' }),
        getBaseRouterRoute: () => '/plugins/profile-link-review/0.1.0/router'
      }
    })
    const root = new Element('root')
    route.onMount({ rootEl: root })
    await all(root, 'button').find(button => button.textContent === 'Scan local profiles').fire('click')
    const rows = all(root, 'tbody')[0]
    assert.deepEqual(all(rows, 'a').map(link => link.href).filter(href => href.startsWith('/a/')),
      [ '/a/account_33', '/a/account_44' ])
    assert.ok(JSON.stringify(root).includes('1 approved hidden; 1 without signals hidden'))

    const [ , showAll, showApproved ] = all(root, 'input')
    showAll.checked = true
    showAll.fire('change')
    assert.equal(rows.children.length, 3)
    showApproved.checked = true
    showApproved.fire('change')
    assert.equal(rows.children.length, 4)
    showAll.checked = false
    showAll.fire('change')
    assert.equal(rows.children.length, 3)
    showApproved.checked = false
    showApproved.fire('change')
    assert.equal(rows.children.length, 2)
  } finally {
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
  }
})

test('administrator scan finds linked and prose-only descriptions, excluding staff by default', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  const requests = []
  let activityRequest
  let reportRequestBody
  globalThis.document = {
    createElement: tag => new Element(tag),
    createTextNode: text => text
  }
  globalThis.fetch = async (url, options) => {
    requests.push(url)
    if (url.endsWith('/review/activity')) activityRequest = JSON.parse(options.body)
    if (url.endsWith('/review/report')) reportRequestBody = JSON.parse(options.body)
    const body = url.endsWith('/review/monitor-status')
      ? sampleMonitorStatus
      : url.endsWith('/review/status')
      ? { data: JSON.parse(options.body).items.map(() => ({ status: 'pending' })) }
      : url.endsWith('/review/activity')
      ? { data: [ { userId: 2, videosCount: 0, commentsCount: 0 }, { userId: 3, videosCount: 4, commentsCount: 12 } ] }
      : url.endsWith('/review/approve')
      ? { status: 'approved' }
      : url.endsWith('/review/flag')
      ? { status: 'flagged' }
      : url.endsWith('/review/clear')
      ? { status: 'pending' }
      : url.endsWith('/review/report')
      ? { reportId: 101, alreadyReported: false }
      : url.includes('/token-sessions')
      ? {
          total: 205,
          data: Array.from({ length: 100 }, (_, index) => url.includes('start=100') && index === 99
            ? { loginIP: '198.51.100.20', lastActivityIP: '198.51.100.21', loginDate: '2026-01-03T00:00:00Z', lastActivityDate: '2026-01-04T00:00:00Z' }
            : { loginIP: '198.51.100.10', lastActivityIP: '198.51.100.11', loginDate: '2026-01-01T00:00:00Z', lastActivityDate: '2026-01-02T00:00:00Z' })
        }
      : url.startsWith('/api/v1/users')
      ? {
          total: 3,
          data: [
            { id: 1, role: { id: 0, label: 'Administrator' }, account: { id: 11, name: 'root', description: 'https://staff.example' } },
            { id: 2, role: { id: 2, label: 'User' }, account: { id: 22, name: 'spam', description: 'https://account.example/path?password=secret', avatars: [
              { width: 24, fileUrl: '/account-24.png' }, { width: 48, fileUrl: '/account-48.png' }
            ] } },
            { id: 3, role: { id: 2, label: 'User' }, account: { id: 33, name: 'creator', description: 'Call us for a quote.', avatars: [
              { width: 32, fileUrl: '/creator-32.png' }
            ] } }
          ]
        }
      : {
          total: 4,
          data: [
            { id: 44, isLocal: true, name: 'spam_channel', description: 'http://channel.example', ownerAccount: { id: 22 }, avatars: [
              { width: 40, fileUrl: 'https://cdn.example/channel-40.png' }
            ] },
            { id: 55, isLocal: true, name: 'root_channel', description: 'http://staff.example', ownerAccount: { id: 11 } },
            { id: 66, isLocal: true, name: 'creator_channel', description: 'Garden and repair videos at garden.example.com/offer?token=private.', ownerAccount: { id: 33 } },
            { id: 77, isLocal: false, name: 'remote_channel', description: 'https://remote.example', ownerAccount: { id: 77 } }
          ]
        }
    return { ok: true, json: async () => body }
  }

  try {
    let route
    client.register({
      registerClientRoute: value => { route = value },
      peertubeHelpers: {
        getUser: () => ({ role: { id: 0, label: 'Administrator' } }),
        getAuthHeader: () => ({ Authorization: 'test' }),
        getBaseRouterRoute: () => '/plugins/profile-link-review/0.1.0/router'
      }
    })
    const root = new Element('root')
    route.onMount({ rootEl: root })
    assert.equal(all(root, 'details').length, 1)
    assert.equal(all(root, 'summary')[0]['aria-label'], 'About moderation queue reports')
    await delay(0)
    assert.ok(JSON.stringify(root).includes('Checking changed profiles every 15 minutes.'))
    assert.ok(JSON.stringify(root).includes('Queued does not confirm delivery.'))
    await all(root, 'button').find(button => button.textContent === 'Scan local profiles').fire('click')
    assert.equal(all(root, 'progress').length, 1)
    assert.equal(all(root, 'label').find(label => label.className === 'profile-link-review-progress-label').hidden, true)
    assert.ok(JSON.stringify(root).includes('Scan complete: 3 users, 3 local channels (4 listed), 4 review items.'))
    assert.equal(all(root, 'tbody')[0].children.length, 3)
    assert.deepEqual(all(root, 'a').filter(a => a.className === 'profile-link-review-profile-link').map(a => a.href),
      [ '/a/spam', '/c/spam_channel', '/c/creator_channel' ])
    assert.deepEqual(all(root, 'img').map(img => img.src), [ '/account-48.png', 'https://cdn.example/channel-40.png' ])
    assert.equal(all(root, 'img')[0].loading, 'lazy')
    assert.equal(all(root, 'img')[0].alt, '')
    assert.ok(JSON.stringify(root).includes('Showing 3 of 4 review items'))
    assert.ok(JSON.stringify(root).includes('Domain: garden.example.com'))
    assert.ok(JSON.stringify(root).includes('0 videos · 0 comments'))
    assert.ok(JSON.stringify(root).includes('4 videos · 12 comments'))
    assert.deepEqual(activityRequest, { userIds: [ 2, 3 ] })
    assert.deepEqual(requests.map(r => r.split('?')[0]), [ '/plugins/profile-link-review/0.1.0/router/review/monitor-status', '/api/v1/users', '/api/v1/video-channels', '/plugins/profile-link-review/0.1.0/router/review/status', '/plugins/profile-link-review/0.1.0/router/review/activity' ])
    assert.ok(!JSON.stringify(root).includes('password=secret'))
    assert.ok(!JSON.stringify(root).includes('token=private'))
    const showAll = all(root, 'input')[1]
    showAll.checked = true
    showAll.fire('change')
    assert.equal(all(root, 'tbody')[0].children.length, 4)
    assert.deepEqual(all(root, 'a').filter(a => a.className === 'profile-link-review-profile-link').map(a => a.href),
      [ '/a/spam', '/a/creator', '/c/spam_channel', '/c/creator_channel' ])
    assert.deepEqual(all(root, 'img').map(img => img.src), [ '/account-48.png', '/creator-32.png', 'https://cdn.example/channel-40.png' ])
    all(root, 'img')[0].fire('error')
    assert.equal(all(root, 'img')[0].hidden, true)
    assert.equal(all(root, 'tbody')[0].children[3].children[1].children[0].children[0].textContent, 'C')
    assert.equal(all(root, 'button').filter(button => button.textContent === 'Approve description').length, 4)
    assert.ok(JSON.stringify(root).includes('Call us for a quote.'))
    assert.equal(all(root, 'button').filter(button => button.textContent === 'Send to moderation queue').length, 3)
    await all(root, 'tbody')[0].children[0].children[5].children.find(child => child instanceof Element && child.textContent === 'Send to moderation queue').fire('click')
    assert.equal(reportRequestBody.kind, 'account')
    assert.equal(reportRequestBody.id, 22)
    assert.match(reportRequestBody.expectedDigest, /^[a-f0-9]{64}$/)
    assert.ok(all(root, 'a').some(a => a.href === '/admin/moderation/abuses/list?id=101'))
    await all(root, 'button').find(button => button.textContent === 'Approve description').fire('click')
    assert.ok(JSON.stringify(root).includes('Approved for this description'))
    assert.equal(all(root, 'tbody')[0].children.length, 4)
    await all(root, 'button').find(button => button.textContent === 'Check session IP').fire('click')
    assert.deepEqual(requests.filter(request => request.includes('/token-sessions')).map(request => new URL(request, 'https://example.test').searchParams.get('start')),
      [ '0', '100' ])
    assert.ok(JSON.stringify(root).includes('198.51.100.21'))
    assert.ok(JSON.stringify(root).includes('Checked 200 newest active sessions of 205'))
    assert.ok(JSON.stringify(root).includes('Latest checked activity'))
    assert.ok(all(root, 'a').some(a => a.href === 'https://ipinfo.io/198.51.100.21'))
    const proseRow = all(root, 'tbody')[0].children[1]
    await all(proseRow, 'button').find(button => button.textContent === 'Flag description').fire('click')
    assert.ok(JSON.stringify(proseRow).includes('Manually flagged'))
    showAll.checked = false
    showAll.fire('change')
    assert.equal(all(root, 'tbody')[0].children.length, 4)
    await all(proseRow, 'button').find(button => button.textContent === 'Clear manual flag').fire('click')
    assert.ok(JSON.stringify(proseRow).includes('Unreviewed prose'))
    assert.equal(all(root, 'tbody')[0].children.length, 3)
    assert.equal(all(root, 'button').filter(button => button.textContent === 'Send to moderation queue').length, 2)
    const reportRequest = requests.find(request => request.endsWith('/review/report'))
    assert.ok(reportRequest)
    await all(root, 'tbody')[0].children[1].children[5].children.find(child => child instanceof Element && child.textContent === 'Send to moderation queue').fire('click')
    assert.equal(reportRequestBody.kind, 'channel')
    assert.equal(reportRequestBody.id, 44)

    const gardenRow = all(root, 'tbody')[0].children[2]
    await all(gardenRow, 'button').find(button => button.textContent === 'Approve description').fire('click')
    assert.equal(all(root, 'tbody')[0].children.length, 2)
    const showApproved = all(root, 'input')[2]
    showApproved.checked = true
    showApproved.fire('change')
    assert.equal(all(root, 'tbody')[0].children.length, 3)
    showApproved.checked = false
    showApproved.fire('change')
    assert.equal(all(root, 'tbody')[0].children.length, 2)

    all(root, 'input')[0].checked = true
    await all(root, 'button').find(button => button.textContent === 'Scan local profiles').fire('click')
    const staffRows = all(root, 'tbody')[0].children.filter(row => all(row, 'a').some(a => a.href === '/a/root' || a.href === '/c/root_channel'))
    assert.equal(staffRows.length, 2)
    assert.ok(staffRows.every(row => all(row, 'button').every(button => button.textContent !== 'Send to moderation queue')))
  } finally {
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
  }
})

test('uncertain moderation handoff requires a rescan before retrying', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  let reportStatus = 502
  let reportCalls = 0
  globalThis.document = { createElement: tag => new Element(tag), createTextNode: text => text }
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/review/report')) {
      reportCalls++
      if (reportStatus === 'network') throw new TypeError('Connection closed')
      return { ok: false, status: reportStatus, json: async () => reportStatus === 502
        ? { error: 'PeerTube did not confirm the report.', outcomeUnknown: true }
        : reportStatus === 500
        ? { error: 'No report request was sent.', outcomeUnknown: false }
        : { error: 'PeerTube report API returned 429' } }
    }
    const body = url.endsWith('/review/monitor-status') ? sampleMonitorStatus
      : url.endsWith('/review/status') ? { data: [ { status: 'pending', reportId: null } ] }
      : url.endsWith('/review/activity') ? { data: [ { userId: 2, videosCount: 0, commentsCount: 0 } ] }
      : url.startsWith('/api/v1/users') ? { total: 1, data: [ {
        id: 2, role: { id: 2 }, account: { id: 22, name: 'sample', description: 'https://link.example.org' }
      } ] }
      : { total: 0, data: [] }
    return { ok: true, json: async () => body }
  }

  try {
    let route
    client.register({
      registerClientRoute: value => { route = value },
      peertubeHelpers: {
        getUser: () => ({ role: 0 }),
        getAuthHeader: () => ({ Authorization: 'test' }),
        getBaseRouterRoute: () => '/plugins/profile-link-review/0.1.0/router'
      }
    })
    const root = new Element('root')
    route.onMount({ rootEl: root })
    await delay(0)
    const scan = all(root, 'button').find(button => button.textContent === 'Scan local profiles')
    await scan.fire('click')
    const first = all(root, 'button').find(button => button.textContent === 'Send to moderation queue')
    await first.fire('click')
    assert.equal(first.disabled, true)
    assert.equal(first.textContent, 'Scan again before retrying')
    assert.ok(JSON.stringify(root).includes('Report outcome unconfirmed. Check the moderation queue'))
    assert.ok(all(root, 'a').some(link => link.href === '/admin/moderation/abuses/list' &&
      link.textContent === 'Open moderation queue'))
    assert.ok(!JSON.stringify(root).includes('Report not sent'))
    assert.equal(reportCalls, 1)

    reportStatus = 429
    await scan.fire('click')
    const second = all(root, 'button').find(button => button.textContent === 'Send to moderation queue')
    await second.fire('click')
    assert.equal(second.disabled, false)
    assert.ok(JSON.stringify(root).includes('Report request failed: PeerTube report API returned 429'))
    assert.equal(reportCalls, 2)

    reportStatus = 500
    await scan.fire('click')
    const prepared = all(root, 'button').find(button => button.textContent === 'Send to moderation queue')
    await prepared.fire('click')
    assert.equal(prepared.disabled, false)
    assert.ok(JSON.stringify(root).includes('Report request failed: No report request was sent.'))
    assert.equal(reportCalls, 3)

    reportStatus = 'network'
    await scan.fire('click')
    const third = all(root, 'button').find(button => button.textContent === 'Send to moderation queue')
    await third.fire('click')
    assert.equal(third.disabled, true)
    assert.equal(reportCalls, 4)
  } finally {
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
  }
})

test('scan bar waits one second, reports a phase count, and hides on completion', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  const previousSetTimeout = globalThis.setTimeout
  const previousClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  let resolveFirstPage
  let resolveSecondPage

  globalThis.document = {
    createElement: tag => new Element(tag),
    createTextNode: text => text
  }
  globalThis.setTimeout = (callback, delay) => {
    assert.equal(delay, 1000)
    const id = nextTimerId++
    timers.set(id, callback)
    return id
  }
  globalThis.clearTimeout = id => timers.delete(id)
  globalThis.fetch = async url => {
    if (url.endsWith('/review/monitor-status')) return { ok: true, json: async () => sampleMonitorStatus }
    if (url.startsWith('/api/v1/users')) {
      const start = Number(new URL(url, 'https://example.test').searchParams.get('start'))
      return new Promise(resolve => {
        if (start === 0) resolveFirstPage = resolve
        else resolveSecondPage = resolve
      })
    }
    return { ok: true, json: async () => ({ total: 0, data: [] }) }
  }

  try {
    let route
    client.register({
      registerClientRoute: value => { route = value },
      peertubeHelpers: {
        getUser: () => ({ role: 0 }),
        getAuthHeader: () => ({}),
        getBaseRouterRoute: () => '/plugins/profile-link-review/0.1.0/router'
      }
    })
    const root = new Element('root')
    route.onMount({ rootEl: root })
    const progress = all(root, 'progress')[0]
    const progressLabel = all(root, 'label').find(label => label.className === 'profile-link-review-progress-label')
    const status = all(root, 'p').find(p => p.role === 'status')
    const scan = all(root, 'button').find(button => button.textContent === 'Scan local profiles').fire('click')

    assert.equal(status.textContent, 'Scanning users…')
    assert.equal(progressLabel.hidden, true)
    assert.equal(timers.size, 1)
    const [ timerId, reveal ] = [...timers][0]
    timers.delete(timerId)
    reveal()
    assert.equal(progressLabel.hidden, false)

    resolveFirstPage({ ok: true, json: async () => ({ total: 101, data: Array(100).fill({}) }) })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(progress.max, 101)
    assert.equal(progress.value, 100)
    assert.equal(progressLabel.children[0].textContent, 'Scanning users')

    resolveSecondPage({ ok: true, json: async () => ({ total: 101, data: [ {} ] }) })
    await scan
    assert.equal(progressLabel.hidden, true)
    assert.equal(timers.size, 0)
    assert.match(status.textContent, /Scan complete: 101 users, 0 local channels \(0 listed\)/)
  } finally {
    globalThis.document = previousDocument
    globalThis.fetch = previousFetch
    globalThis.setTimeout = previousSetTimeout
    globalThis.clearTimeout = previousClearTimeout
  }
})
