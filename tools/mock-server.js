'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { descriptionDigest, reportKey, reportedAbuseId, reviewKey, reviewState, validReference, validField, isDigest } = require('../lib/reviews')
const { descriptionSignals } = require('../lib/signals')
const manifest = require('../package.json')
const clientScriptPath = manifest.clientScripts[0].script
const clientCssPath = manifest.css[0]
const routerRoute = `/plugins/profile-link-review/${manifest.version}/router`
const reviewRoute = `${routerRoute}/review`

const reviews = new Map()
const reports = new Map()
let nextReportId = 100

const users = [
  { id: 1, role: { id: 0, label: 'Administrator' },
    account: { id: 11, name: 'root', description: 'Admin link: https://instance.example/about' } },
  { id: 2, role: { id: 2, label: 'User' },
    account: { id: 22, name: 'seo_spammer', description: 'Visit https://rank.example/offer?ref=private',
      avatars: [ { width: 40, fileUrl: '/mock-avatar/account.svg' } ] } },
  { id: 3, role: { id: 2, label: 'User' }, account: { id: 33, name: 'creator', description: 'Videos about gardening and repair.' } }
]

const channels = [
  { id: 1, isLocal: true, name: 'root_channel', description: '', ownerAccount: { id: 11 } },
  { id: 2, isLocal: true, name: 'seo_channel', description: '[More](http://links.example)', ownerAccount: { id: 22 },
    avatars: [ { width: 40, fileUrl: '/mock-avatar/channel.svg' } ] },
  { id: 3, isLocal: true, name: 'garden_channel', description: 'Weekly videos about gardening.',
    support: 'Support these videos at https://garden.example.com/fund?token=private.', ownerAccount: { id: 33 } }
]

const sessions = {
  2: [
    {
      id: 10,
      loginIP: '203.0.113.20',
      loginDate: '2026-11-20T09:00:00Z',
      lastActivityIP: '203.0.113.21',
      lastActivityDate: '2026-11-21T09:00:00Z'
    }
  ]
}

const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Profile link review mock</title>
<link rel="stylesheet" href="/${clientCssPath}">
<style>:root{--primary:#c86424;--fg:#242424;--fg-300:#575757;--bg:#fff;--bg-secondary-400:#f1eeeb;
--border-primary:#a84b11;--border-secondary:#ddd5cd;--input-check-active-bg:var(--primary)}
@media (prefers-color-scheme: dark){:root{--primary:#f49a53;--fg:#f4eee9;--fg-300:#d0c3b9;
--bg:#181412;--bg-secondary-400:#29221e;--border-primary:#f49a53;--border-secondary:#5c4c43}}
body{font:16px system-ui;max-width:1280px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:var(--fg);background:var(--bg)}
.peertube-button{font:inherit;border:1px solid var(--primary);border-radius:.5rem;padding:.45rem .8rem;cursor:pointer}
.peertube-button-link{display:inline-block;font:inherit;border:1px solid var(--primary);border-radius:.5rem;padding:.45rem .8rem;text-decoration:none}
.primary-button{background:var(--primary);color:#fff}.secondary-button{background:var(--bg);color:var(--primary)}
.peertube-button:disabled{opacity:.5;cursor:default}</style>
<p><strong>Local mock:</strong> sample users, channels, and sessions only. No PeerTube server is running.</p>
<main id="app"></main>
<script type="module">
import { register } from '/${clientScriptPath}'
let route
register({
  registerClientRoute: value => { route = value },
  peertubeHelpers: {
    getUser: () => ({ role: { id: 0, label: 'Administrator' } }),
    getAuthHeader: () => ({ Authorization: 'Bearer mock' }),
    getBaseRouterRoute: () => '${routerRoute}'
  }
})
route.onMount({ rootEl: document.querySelector('#app') })
</script></html>`

function sendJson (res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function page (items, url) {
  const start = Math.max(0, Number(url.searchParams.get('start')) || 0)
  const count = Math.min(100, Math.max(0, Number(url.searchParams.get('count')) || 15))
  return { total: items.length, data: items.slice(start, start + count) }
}

async function handler (req, res) {
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname.startsWith(`${reviewRoute}/`)) {
    if (req.method !== 'POST') return sendJson(res, { error: 'Method not allowed' }, 405)
    if (req.headers.authorization !== 'Bearer mock') return sendJson(res, { error: 'Unauthorized' }, 401)
    let payload
    try {
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 65536) return sendJson(res, { error: 'Too large' }, 413)
      }
      payload = JSON.parse(raw)
    } catch {
      return sendJson(res, { error: 'Invalid JSON' }, 400)
    }
    if (url.pathname.endsWith('/monitor-status')) {
      return sendJson(res, {
        enabled: true, intervalMinutes: 15, running: false, overdue: false,
        emailConfigured: true, emailInvalid: false,
        lastSuccess: {
          at: '2026-12-03T10:00:00.000Z', accountsChecked: 3, channelsChecked: 3,
          accountBacklog: false, channelBacklog: false
        },
        lastError: null,
        lastEmailJobQueuedAt: '2026-12-03T09:30:00.000Z',
        lastTestEmailJobQueuedAt: null,
        nextTestEmailAllowedAt: null,
        telegram: { configured: false, invalid: false, queued: 0, nextAttemptAt: null,
          lastAcceptedAt: null, lastErrorAt: null, lastErrorCode: null, discarded: 0,
          lastTestAcceptedAt: null, nextTestAllowedAt: null }
      })
    }
    if (url.pathname.endsWith('/test-email')) {
      return sendJson(res, { error: 'The local mock does not send email.' }, 501)
    }
    if (url.pathname.endsWith('/test-telegram')) {
      return sendJson(res, { error: 'The local mock does not send Telegram alerts.' }, 501)
    }
    if (url.pathname.endsWith('/subject')) {
      const { kind, id, field = 'description' } = payload
      if (!validReference(kind, id) || !validField(kind, field)) return sendJson(res, { error: 'Invalid profile reference' }, 400)
      const owner = kind === 'account'
        ? users.find(user => user.account.id === id)
        : users.find(user => user.account.id === channels.find(channel => channel.id === id)?.ownerAccount.id)
      const profile = kind === 'account' ? owner?.account : channels.find(channel => channel.id === id)
      if (!profile || !owner) return sendJson(res, { error: 'Local profile not found' }, 404)
      if (owner.role.id !== 2) return sendJson(res, { error: 'Staff profiles are excluded from alerts' }, 403)
      return sendJson(res, { item: { kind, id, handle: profile.name, description: profile[field] || '', userId: owner.id } })
    }
    if (url.pathname.endsWith('/status')) {
      if (!Array.isArray(payload.items) || payload.items.length > 100 ||
          payload.items.some(item => !validReference(item?.kind, item?.id) || !validField(item?.kind, item?.field) || !isDigest(item?.digest))) {
        return sendJson(res, { error: 'Invalid items' }, 400)
      }
      return sendJson(res, {
        data: payload.items.map(item => ({
          status: reviewState(reviews.get(reviewKey(item.kind, item.id, item.field)), item.digest),
          reportId: reportedAbuseId(reports.get(reportKey(item.kind, item.id, item.field)), item.digest)
        }))
      })
    }
    if (url.pathname.endsWith('/activity')) {
      if (!Array.isArray(payload.userIds) || payload.userIds.length > 100 ||
          payload.userIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
        return sendJson(res, { error: 'Invalid user references' }, 400)
      }
      const activity = new Map([
        [ 1, { videosCount: 6, commentsCount: 10 } ],
        [ 2, { videosCount: 0, commentsCount: 0 } ],
        [ 3, { videosCount: 4, commentsCount: 12 } ]
      ])
      return sendJson(res, {
        data: [ ...new Set(payload.userIds) ].filter(id => activity.has(id))
          .map(userId => ({ userId, ...activity.get(userId) }))
      })
    }
    if (url.pathname.endsWith('/report')) {
      const { kind, id, field = 'description', expectedDigest } = payload
      if (!validReference(kind, id) || !validField(kind, field) || !isDigest(expectedDigest)) return sendJson(res, { error: 'Invalid profile reference' }, 400)
      const profile = (kind === 'account' ? users.map(user => user.account) : channels).find(item => item.id === id)
      if (!profile) return sendJson(res, { error: 'Local profile not found' }, 404)
      if ((kind === 'account' && id === 11) || (kind === 'channel' && profile.ownerAccount.id === 11)) {
        return sendJson(res, { error: 'Staff profiles cannot be reported here' }, 403)
      }
      const reviewText = profile[field]
      const digest = descriptionDigest(reviewText)
      if (digest !== expectedDigest) return sendJson(res, { error: 'Profile changed; rescan before reporting' }, 409)
      const key = reportKey(kind, id, field)
      const existingId = reportedAbuseId(reports.get(key), digest)
      if (existingId) return sendJson(res, { reportId: existingId, alreadyReported: true })
      const state = reviewState(reviews.get(reviewKey(kind, id, field)), digest)
      if (state === 'approved' || (descriptionSignals(reviewText).length === 0 && state !== 'flagged')) {
        return sendJson(res, { error: 'Flag this description before reporting it' }, 409)
      }
      const reportId = ++nextReportId
      reports.set(key, { digest, abuseId: reportId })
      return sendJson(res, { reportId, alreadyReported: false })
    }
    const decision = /^(approve|flag|clear)$/.exec(url.pathname.slice(`${reviewRoute}/`.length))?.[1]
    if (decision) {
      const { kind, id, field = 'description', expectedDigest } = payload
      if (!validReference(kind, id) || !validField(kind, field) || !isDigest(expectedDigest)) return sendJson(res, { error: 'Invalid reference' }, 400)
      const source = kind === 'account' ? users.map(user => user.account) : channels
      const profile = source.find(item => item.id === id)
      if (!profile) return sendJson(res, { error: 'Not found' }, 404)
      if (descriptionDigest(profile[field]) !== expectedDigest) return sendJson(res, { error: 'Profile changed' }, 409)
      const key = reviewKey(kind, id, field)
      if (decision === 'clear') {
        if (reviewState(reviews.get(key), expectedDigest) !== 'flagged') return sendJson(res, { error: 'Flag changed' }, 409)
        reviews.delete(key)
        return sendJson(res, { status: 'pending' })
      }
      const status = decision === 'approve' ? 'approved' : 'flagged'
      reviews.set(key, { digest: expectedDigest, status })
      return sendJson(res, { status })
    }
    return sendJson(res, { error: 'Not found' }, 404)
  }

  if (req.method !== 'GET') return sendJson(res, { error: 'Read-only mock' }, 405)

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.end(html)
  }
  if (url.pathname === `/${clientScriptPath}`) {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
    return fs.createReadStream(path.join(__dirname, '..', clientScriptPath)).pipe(res)
  }
  if (url.pathname === `/${clientCssPath}`) {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' })
    return fs.createReadStream(path.join(__dirname, '..', clientCssPath)).pipe(res)
  }
  if (url.pathname === '/mock-avatar/account.svg' || url.pathname === '/mock-avatar/channel.svg') {
    const channel = url.pathname.endsWith('/channel.svg')
    const color = channel ? '#3d77a7' : '#9d4e83'
    const initial = channel ? 'C' : 'A'
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
    return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="${color}"/><text x="20" y="27" text-anchor="middle" font-size="21" font-family="sans-serif" fill="white">${initial}</text></svg>`)
  }
  if (url.pathname === '/api/v1/users') {
    if (req.headers.authorization !== 'Bearer mock') return sendJson(res, { error: 'Unauthorized' }, 401)
    return sendJson(res, page(users, url))
  }
  if (url.pathname === '/api/v1/video-channels') return sendJson(res, page(channels, url))

  const sessionMatch = /^\/api\/v1\/users\/(\d+)\/token-sessions$/.exec(url.pathname)
  if (sessionMatch) {
    if (req.headers.authorization !== 'Bearer mock') return sendJson(res, { error: 'Unauthorized' }, 401)
    return sendJson(res, page(sessions[Number(sessionMatch[1])] || [], url))
  }

  const profileMatch = /^\/(a|c)\/([^/]+)$/.exec(url.pathname)
  if (profileMatch) {
    const items = profileMatch[1] === 'a' ? users.map(user => user.account) : channels
    const item = items.find(value => value.name === decodeURIComponent(profileMatch[2]))
    if (!item) return sendJson(res, { error: 'Not found' }, 404)
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end(`${item.name}\n\n${item.description || ''}`)
  }

  return sendJson(res, { error: 'Not found' }, 404)
}

if (require.main === module) {
  const port = Number(process.env.PEERTUBE_PLUGIN_MOCK_PORT) || 8765
  http.createServer(handler).listen(port, '127.0.0.1', () => {
    process.stdout.write(`Profile link review mock: http://127.0.0.1:${port}/\n`)
  })
}

module.exports = { handler }
