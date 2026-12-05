'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const net = require('node:net')
const path = require('node:path')
const { chromium } = require('playwright')
const manifest = require('../../package.json')
const { descriptionDigest } = require('../../lib/reviews')
const { checkInstalledPage } = require('./check-ui')
const { saveFramedScreenshot } = require('../screenshot-frame')

const composeFile = path.join(__dirname, 'compose.yml')
const multiprocess = process.argv.includes('--multiprocess')
assert.ok(!multiprocess || !process.argv.includes('--ui-only'), '--multiprocess and --ui-only are separate checks')
const composeArgs = [ '-f', composeFile, ...(multiprocess ? [ '-f', path.join(__dirname, 'compose-multiprocess.yml') ] : []) ]
const project = `plrtest${randomBytes(4).toString('hex')}`

async function freePort () {
  const server = net.createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

function runCompose (args, env) {
  return new Promise((resolve, reject) => {
    const process = spawn('docker', [ 'compose', ...composeArgs, '-p', project, ...args ], {
      env, stdio: 'inherit', windowsHide: true
    })
    process.once('error', reject)
    process.once('exit', code => code === 0 ? resolve() : reject(new Error(`Docker Compose exited ${code}`)))
  })
}

function runComposeCapture (args, env) {
  return new Promise((resolve, reject) => {
    let output = ''
    let errors = ''
    const process = spawn('docker', [ 'compose', ...composeArgs, '-p', project, ...args ], {
      env, windowsHide: true
    })
    process.stdout.on('data', chunk => { output += chunk })
    process.stderr.on('data', chunk => { errors += chunk })
    process.once('error', reject)
    process.once('exit', code => code === 0 ? resolve(output) : reject(new Error(`Docker Compose exited ${code}: ${errors}`)))
  })
}

async function restartPeerTube (env) {
  // A plain Compose restart can occasionally leave PeerTube rebinding its old
  // listen port inside the same disposable container. Recreate only that
  // container; the named database, config and data volumes stay in place.
  await runCompose([ 'stop', 'peertube' ], env)
  await runCompose([ 'rm', '-f', 'peertube' ], env)
  await runCompose([ 'up', '-d', '--wait', '--wait-timeout', '300', 'peertube' ], env)
}

async function savedReviewKeys (env, kind, id) {
  const keys = [ `review-v1-${kind}-${id}`, `native-report-v1-${kind}-${id}`, `monitor-seen:${kind}:${id}` ]
  if (kind === 'channel') keys.push(`review-v1-channel-support-${id}`, `native-report-v1-channel-support-${id}`, `monitor-seen:channel-support:${id}`)
  const sql = 'SELECT jsonb_object_keys("storage") FROM "plugin" WHERE "name" = \'profile-link-review\''
  const output = await runComposeCapture([ 'exec', '-T', 'postgres', 'psql', '-U', 'peertube', '-d', 'peertube', '-At', '-c', sql ], env)
  return keys.filter(key => output.split(/\r?\n/).includes(key))
}

async function waitFor (url, label, timeoutMs = 300000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url)
      if (response.ok) return response
    } catch { /* The disposable server is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw new Error(`${label} did not become ready within ${timeoutMs / 1000} seconds`)
}

async function waitUntil (check, label, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const result = await check()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`${label} did not complete within ${timeoutMs / 1000} seconds`)
}

async function request (baseUrl, route, { method = 'GET', token, body, form, expectStatus } = {}) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body) headers['Content-Type'] = 'application/json'
  if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded'
  const response = await fetch(new URL(route, baseUrl), {
    method, headers,
    body: body ? JSON.stringify(body) : form ? new URLSearchParams(form) : undefined
  })
  if (expectStatus ? response.status !== expectStatus : !response.ok) {
    throw new Error(`${method} ${route} returned HTTP ${response.status}`)
  }
  return response.status === 204 ? null : response.json()
}

async function tokenFor (baseUrl, username, password) {
  const client = await request(baseUrl, '/api/v1/oauth-clients/local')
  const token = await request(baseUrl, '/api/v1/users/token', {
    method: 'POST',
    form: {
      grant_type: 'password', client_id: client.client_id, client_secret: client.client_secret,
      username, password
    }
  })
  assert.ok(token.access_token)
  return token.access_token
}

async function messagesWithSubject (mailUrl, subject) {
  const list = await request(mailUrl, '/api/v1/messages')
  return (list.messages || []).filter(message => (message.Subject || message.subject || '').endsWith(subject))
}

async function captureMail (mailUrl, messageId) {
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({
      viewport: { width: 800, height: 900 }, deviceScaleFactor: 1,
      colorScheme: 'light', locale: 'en-US', reducedMotion: 'reduce'
    })
    try {
      const page = await context.newPage()
      const response = await page.goto(`${mailUrl}/view/${encodeURIComponent(messageId)}.html`, { waitUntil: 'networkidle' })
      assert.equal(response?.status(), 200, 'Mailpit must expose the actual HTML email')
      assert.match(await page.locator('body').innerText(), /PeerTube channel Support text needs review/)
      assert.match(await page.locator('body').innerText(), /View in your notifications/)
      const footer = await page.getByText('Manage your notification preferences in your profile').boundingBox()
      assert.ok(footer, 'PeerTube mail footer must be visible')
      const screenshot = await page.screenshot({
        clip: { x: 0, y: 0, width: 800, height: Math.ceil(footer.y + footer.height + 56) },
        animations: 'disabled', caret: 'hide', scale: 'css'
      })
      await saveFramedScreenshot(page, screenshot, path.join(__dirname, '..', '..', 'docs', 'images', 'review-email.png'))
    } finally {
      await context.close()
    }
  } finally {
    await browser.close()
  }
}

async function main () {
  const port = await freePort()
  let mailPort = await freePort()
  while (mailPort === port) mailPort = await freePort()
  let secondaryPort = await freePort()
  while (secondaryPort === port || secondaryPort === mailPort) secondaryPort = await freePort()
  const env = {
    ...process.env,
    PLR_TEST_PORT: String(port),
    PLR_TEST_MAIL_PORT: String(mailPort),
    PLR_TEST_SECONDARY_PORT: String(secondaryPort),
    PLR_TEST_IMAGE: process.argv.find(arg => arg.startsWith('--image='))?.slice('--image='.length) ||
      process.env.PLR_TEST_IMAGE || 'chocobozzz/peertube:v8.3.2',
    PLR_TEST_ROOT_PASSWORD: `${randomBytes(18).toString('base64url')}A1!`,
    PLR_TEST_DB_PASSWORD: randomBytes(24).toString('hex'),
    PLR_TEST_SECRET: randomBytes(32).toString('hex'),
    PLR_TEST_S3_KEY: `plr${randomBytes(8).toString('hex')}`,
    PLR_TEST_S3_SECRET: randomBytes(24).toString('hex')
  }
  const baseUrl = `http://127.0.0.1:${port}`
  const secondaryUrl = `http://127.0.0.1:${secondaryPort}`
  const mailUrl = `http://127.0.0.1:${mailPort}`
  let started = false
  try {
    process.stdout.write(`Starting disposable ${env.PLR_TEST_IMAGE} instance (${project})\n`)
    if (multiprocess) {
      assert.match(env.PLR_TEST_IMAGE, /:v9\./, 'Multiprocess checks require a PeerTube 9 image')
      await runCompose([ 'up', '-d', '--wait', '--wait-timeout', '300', 'postgres', 'redis', 'mailpit', 's3' ], env)
      started = true
      const createBucket = `const { S3Client, CreateBucketCommand } = require('@aws-sdk/client-s3'); ` +
        `const client = new S3Client({ endpoint: 'http://s3:9000', region: 'us-east-1', forcePathStyle: true, ` +
        `credentials: { accessKeyId: process.env.PLR_TEST_S3_KEY, secretAccessKey: process.env.PLR_TEST_S3_SECRET } }); ` +
        `client.send(new CreateBucketCommand({ Bucket: 'peertube' })).catch(error => { console.error(error.name); process.exitCode = 1 })`
      await runCompose([ 'run', '--rm', '--no-deps', '-e', 'PLR_TEST_S3_KEY', '-e', 'PLR_TEST_S3_SECRET',
        '--entrypoint', 'node', 'peertube', '-e', createBucket ], env)
      await runCompose([ 'up', '-d', '--wait', '--wait-timeout', '300', 'peertube' ], env)
    } else {
      await runCompose([ 'up', '-d', '--wait', '--wait-timeout', '300' ], env)
      started = true
    }
    await waitFor(`${baseUrl}/api/v1/config`, 'PeerTube')
    process.stdout.write('Installing the plugin through PeerTube’s disk installer\n')
    await runCompose([ 'exec', '-T', 'peertube', 'node', 'dist/scripts/plugin/install.js',
      '-p', '/peertube-plugin-profile-link-review' ], env)
    await restartPeerTube(env)
    await waitFor(`${baseUrl}/plugins/profile-link-review/${manifest.version}/client-scripts/${manifest.clientScripts[0].script}`,
      'Installed plugin')
    process.stdout.write('Stock PeerTube registered the plugin and served its current client script\n')
    const adminToken = await tokenFor(baseUrl, 'root', env.PLR_TEST_ROOT_PASSWORD)
    const initialStatus = await request(baseUrl, '/plugins/profile-link-review/router/review/monitor-status', {
      method: 'POST', token: adminToken
    })
    assert.equal(initialStatus.enabled, false)
    const username = `reviewtest${randomBytes(4).toString('hex')}`
    const userPassword = `${randomBytes(18).toString('base64url')}A1!`
    await request(baseUrl, '/api/v1/users', {
      method: 'POST', token: adminToken,
      body: { username, password: userPassword, email: `${username}@review-test.invalid`, role: 2 }
    })
    const userToken = await tokenFor(baseUrl, username, userPassword)
    const user = await request(baseUrl, '/api/v1/users/me', { token: userToken })
    assert.equal(user.username, username)
    const sessions = await request(baseUrl,
      `/api/v1/users/${user.id}/token-sessions?start=0&count=100&sort=-createdAt`, { token: adminToken })
    assert.ok(Number.isSafeInteger(sessions.total) && sessions.total >= 1)
    assert.ok(Array.isArray(sessions.data) && sessions.data.length >= 1)
    assert.ok(Number.isFinite(Date.parse(sessions.data[0].lastActivityDate || sessions.data[0].loginDate)))
    process.stdout.write('Disposable user and administrator session API flows passed\n')

    if (process.argv.includes('--ui-only')) {
      const channelName = `revchan${randomBytes(4).toString('hex')}`
      await request(baseUrl, '/api/v1/video-channels', {
        method: 'POST', token: userToken,
        body: { name: channelName, displayName: 'Review test channel',
          description: 'Visit https://example.invalid/synthetic-profile-link',
          support: 'Fund videos at https://fund.example.invalid/synthetic-support' }
      })
      await checkInstalledPage({ baseUrl, password: env.PLR_TEST_ROOT_PASSWORD, expectedHandle: channelName, expectedSupport: true })
      process.stdout.write('Stock PeerTube review page scanned at phone and desktop widths in both color schemes\n')
      return
    }

    await request(baseUrl, `/api/v1/plugins/${manifest.name}/settings`, {
      method: 'PUT', token: adminToken,
      body: { settings: {
        'review-email-enabled': true,
        'review-alert-email': 'reviewer@review-test.invalid',
        'review-sweep-minutes': '5'
      } }
    })
    const monitorRoute = '/plugins/profile-link-review/router/review/monitor-status'
    const activeStatus = await request(baseUrl, monitorRoute, { method: 'POST', token: adminToken })
    assert.equal(activeStatus.enabled, true)
    assert.equal(activeStatus.emailConfigured, true)
    process.stdout.write('Reinstalling the plugin to verify saved alert settings survive an upgrade\n')
    await runCompose([ 'exec', '-T', 'peertube', 'node', 'dist/scripts/plugin/install.js',
      '-p', '/peertube-plugin-profile-link-review' ], env)
    await restartPeerTube(env)
    await waitFor(`${baseUrl}/plugins/profile-link-review/${manifest.version}/client-scripts/${manifest.clientScripts[0].script}`,
      'Reinstalled plugin')
    const restoredStatus = await request(baseUrl, monitorRoute, { method: 'POST', token: adminToken })
    assert.equal(restoredStatus.enabled, true, 'Saved sweep interval survives reinstall')
    assert.equal(restoredStatus.emailConfigured, true, 'Saved email destination and switch survive reinstall')
    if (process.argv.includes('--capture-mail')) {
      const support = 'Support these sample videos at https://fund.example.invalid/donate?token=synthetic-secret'
      const channelName = 'sample_support_channel'
      await request(baseUrl, '/api/v1/video-channels', {
        method: 'POST', token: userToken,
        body: { name: channelName, displayName: 'Sample Support channel',
          description: 'Sample videos about gardening.', support }
      })
      const channel = await request(baseUrl, `/api/v1/video-channels/${channelName}`)
      assert.equal(channel.support, support)
      const alerts = await waitUntil(async () => {
        const current = await messagesWithSubject(mailUrl, 'PeerTube channel Support text needs review')
        return current.length === 1 ? current : null
      }, 'Support alert delivery')
      const alertId = alerts[0].ID || alerts[0].id
      const mail = await request(mailUrl, `/api/v1/message/${encodeURIComponent(alertId)}`)
      assert.ok(!JSON.stringify(mail).includes('synthetic-secret'))
      assert.ok(JSON.stringify(mail).includes(`field=support`))
      await captureMail(mailUrl, alertId)
      const reviewRoute = '/plugins/profile-link-review/router/review'
      const supportReference = { kind: 'channel', id: channel.id, field: 'support' }
      const supportDigest = descriptionDigest(support)
      const flagged = await request(baseUrl, `${reviewRoute}/flag`, {
        method: 'POST', token: adminToken,
        body: { ...supportReference, expectedDigest: supportDigest }
      })
      assert.equal(flagged.status, 'flagged')
      const report = await request(baseUrl, `${reviewRoute}/report`, {
        method: 'POST', token: adminToken,
        body: { ...supportReference, expectedDigest: supportDigest }
      })
      assert.ok(Number.isSafeInteger(report.reportId))
      process.stdout.write('Captured stock PeerTube Support alert email and created a synthetic Support moderation report\n')
      return
    }
    const testEmailResult = await request(baseUrl, '/plugins/profile-link-review/router/review/test-email', {
      method: 'POST', token: adminToken
    })
    assert.ok(testEmailResult.queuedAt)
    await waitUntil(async () => (await messagesWithSubject(mailUrl, 'PeerTube Profile Link Review test email')).length === 1,
      'Test email delivery')
    process.stdout.write('Opt-in settings and test email reached the disposable mail sink\n')

    await request(baseUrl, `/api/v1/plugins/${manifest.name}/settings`, {
      method: 'PUT', token: adminToken,
      body: { settings: { 'review-email-enabled': true, 'review-alert-email': 'reviewer@review-test.invalid', 'review-sweep-minutes': '0' } }
    })
    assert.equal((await request(baseUrl, monitorRoute, { method: 'POST', token: adminToken })).enabled, false)
    await request(baseUrl, `/api/v1/plugins/${manifest.name}/settings`, {
      method: 'PUT', token: adminToken,
      body: { settings: { 'review-email-enabled': true, 'review-alert-email': 'reviewer@review-test.invalid', 'review-sweep-minutes': '5' } }
    })
    assert.equal((await request(baseUrl, monitorRoute, { method: 'POST', token: adminToken })).enabled, true)
    process.stdout.write('Stock PeerTube applied monitoring off and on without a restart\n')

    if (multiprocess) {
      await runCompose([ 'up', '-d', '--wait', '--wait-timeout', '300', 'secondary' ], env)
      await waitFor(`${secondaryUrl}/api/v1/ping`, 'PeerTube secondary')
      const secondaryRoute = await fetch(`${secondaryUrl}/plugins/profile-link-review/router/review/monitor-status`, {
        method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }
      })
      assert.equal(secondaryRoute.status, 421, 'Plugin routes must be served by the primary')
      const channelName = `revchan${randomBytes(4).toString('hex')}`
      await request(secondaryUrl, '/api/v1/video-channels', {
        method: 'POST', token: userToken,
        body: { name: channelName, displayName: 'Secondary hook test',
          description: 'Visit https://example.invalid/secondary-only',
          support: 'Funding at https://fund.example.invalid/secondary-only' }
      })
      const channel = await request(baseUrl, `/api/v1/video-channels/${channelName}`)
      await waitUntil(async () => (await messagesWithSubject(mailUrl,
        'PeerTube profile description needs review')).length === 1, 'Secondary channel alert')
      await waitUntil(async () => (await savedReviewKeys(env, 'channel', channel.id))
        .includes(`monitor-seen:channel:${channel.id}`), 'Primary alert marker')
      await waitUntil(async () => (await messagesWithSubject(mailUrl,
        'PeerTube channel Support text needs review')).length === 1, 'Secondary channel Support alert')
      await waitUntil(async () => (await savedReviewKeys(env, 'channel', channel.id))
        .includes(`monitor-seen:channel-support:${channel.id}`), 'Primary Support alert marker')
      process.stdout.write('Secondary channel hook reached the primary and queued description and Support alerts\n')
      await request(secondaryUrl, `/api/v1/video-channels/${channelName}`, {
        method: 'DELETE', token: userToken, expectStatus: 204
      })
      await waitUntil(async () => (await savedReviewKeys(env, 'channel', channel.id)).length === 0,
        'Secondary deletion cleanup', 15000)
      process.stdout.write('Secondary deletion hook cleared the primary plugin record\n')

      const burstName = `revburst${randomBytes(4).toString('hex')}`
      const firstDescription = 'First edit https://example.invalid/first-burst'
      const finalDescription = 'Final edit https://example.invalid/final-burst'
      await request(secondaryUrl, '/api/v1/video-channels', {
        method: 'POST', token: userToken,
        body: { name: burstName, displayName: 'Secondary edit burst' }
      })
      await request(secondaryUrl, `/api/v1/video-channels/${burstName}`, {
        method: 'PUT', token: userToken, body: { description: firstDescription }
      })
      await request(secondaryUrl, `/api/v1/video-channels/${burstName}`, {
        method: 'PUT', token: userToken, body: { description: finalDescription }
      })
      const burstAlerts = await waitUntil(async () => {
        const messages = await messagesWithSubject(mailUrl, 'PeerTube profile description needs review')
        return messages.length === 2 ? messages : null
      }, 'Coalesced secondary channel alert')
      const burstMessages = await Promise.all(burstAlerts.map(message =>
        request(mailUrl, `/api/v1/message/${encodeURIComponent(message.ID || message.id)}`)))
      assert.ok(burstMessages.some(message => JSON.stringify(message).includes(descriptionDigest(finalDescription))))
      await new Promise(resolve => setTimeout(resolve, 3500))
      assert.equal((await messagesWithSubject(mailUrl, 'PeerTube profile description needs review')).length, 2)
      process.stdout.write('Rapid secondary channel edits produced one alert for the final description\n')
      return
    }

    const channelName = `revchan${randomBytes(4).toString('hex')}`
    const channelDescription = 'Visit https://example.invalid/private?token=synthetic-secret'
    await request(baseUrl, '/api/v1/video-channels', {
      method: 'POST', token: userToken,
      body: { name: channelName, displayName: 'Review test channel', description: channelDescription }
    })
    const channel = await request(baseUrl, `/api/v1/video-channels/${channelName}`)
    assert.ok(Number.isSafeInteger(channel.id))
    const alertSubject = 'PeerTube profile description needs review'
    const alerts = await waitUntil(async () => {
      const current = await messagesWithSubject(mailUrl, alertSubject)
      return current.length === 1 ? current : null
    }, 'Channel alert delivery')
    const alertId = alerts[0].ID || alerts[0].id
    const alertMessage = await request(mailUrl, `/api/v1/message/${encodeURIComponent(alertId)}`)
    assert.ok(!JSON.stringify(alertMessage).includes('synthetic-secret'))
    assert.ok(!JSON.stringify(alertMessage).includes('/private?'))
    const review = await request(baseUrl, '/plugins/profile-link-review/router/review/status', {
      method: 'POST', token: adminToken,
      body: { items: [ { kind: 'channel', id: channel.id, digest: descriptionDigest(channelDescription) } ] }
    })
    assert.equal(review.data[0].status, 'pending')
    process.stdout.write('Committed channel edit triggered one private, focused review email\n')

    const reviewRoute = '/plugins/profile-link-review/router/review'
    const channelReference = { kind: 'channel', id: channel.id }
    const initialDigest = descriptionDigest(channelDescription)
    await request(baseUrl, `/api/v1/video-channels/${channelName}`, {
      method: 'PUT', token: userToken, body: { description: channelDescription }
    })
    await new Promise(resolve => setTimeout(resolve, 3500))
    assert.equal((await messagesWithSubject(mailUrl, alertSubject)).length, 1,
      'Saving the same description must not alert twice')

    const approval = await request(baseUrl, `${reviewRoute}/approve`, {
      method: 'POST', token: adminToken,
      body: { ...channelReference, expectedDigest: initialDigest }
    })
    assert.equal(approval.status, 'approved')
    const approved = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken,
      body: { items: [ { ...channelReference, digest: initialDigest } ] }
    })
    assert.equal(approved.data[0].status, 'approved')

    const changedDescription = 'Updated: https://example.invalid/another-private-path'
    await request(baseUrl, `/api/v1/video-channels/${channelName}`, {
      method: 'PUT', token: userToken, body: { description: changedDescription }
    })
    const changedDigest = descriptionDigest(changedDescription)
    const staleApproval = await request(baseUrl, `${reviewRoute}/approve`, {
      method: 'POST', token: adminToken, expectStatus: 409,
      body: { ...channelReference, expectedDigest: initialDigest }
    })
    assert.match(staleApproval.error, /changed/i)
    const changedStatus = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken,
      body: { items: [ { ...channelReference, digest: changedDigest } ] }
    })
    assert.equal(changedStatus.data[0].status, 'pending')
    await waitUntil(async () => (await messagesWithSubject(mailUrl, alertSubject)).length === 2,
      'Changed-description alert delivery')
    const channelSupport = 'Support videos at https://fund.example.invalid/thank-you?token=synthetic-secret'
    await request(baseUrl, `/api/v1/video-channels/${channelName}`, {
      method: 'PUT', token: userToken, body: { support: channelSupport }
    })
    const supportAlerts = await waitUntil(async () => {
      const current = await messagesWithSubject(mailUrl, 'PeerTube channel Support text needs review')
      return current.length === 1 ? current : null
    }, 'Channel Support alert delivery')
    const supportMail = await request(mailUrl,
      `/api/v1/message/${encodeURIComponent(supportAlerts[0].ID || supportAlerts[0].id)}`)
    assert.ok(JSON.stringify(supportMail).includes('field=support'))
    assert.ok(!JSON.stringify(supportMail).includes('synthetic-secret'))
    const supportReference = { ...channelReference, field: 'support' }
    const supportDigest = descriptionDigest(channelSupport)
    const focusedSupport = await request(baseUrl, `${reviewRoute}/subject`, {
      method: 'POST', token: adminToken, body: supportReference
    })
    assert.equal(focusedSupport.item.description, channelSupport)
    const supportApproval = await request(baseUrl, `${reviewRoute}/approve`, {
      method: 'POST', token: adminToken, body: { ...supportReference, expectedDigest: supportDigest }
    })
    assert.equal(supportApproval.status, 'approved')
    const separateStatuses = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken,
      body: { items: [ { ...supportReference, digest: supportDigest }, { ...channelReference, digest: changedDigest } ] }
    })
    assert.deepEqual(separateStatuses.data.map(item => item.status), [ 'approved', 'pending' ])
    const supportFlag = await request(baseUrl, `${reviewRoute}/flag`, {
      method: 'POST', token: adminToken, body: { ...supportReference, expectedDigest: supportDigest }
    })
    assert.equal(supportFlag.status, 'flagged')
    const supportReport = await request(baseUrl, `${reviewRoute}/report`, {
      method: 'POST', token: adminToken, body: { ...supportReference, expectedDigest: supportDigest }
    })
    assert.ok(Number.isSafeInteger(supportReport.reportId))
    const supportReported = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken, body: { items: [ { ...supportReference, digest: supportDigest } ] }
    })
    assert.equal(supportReported.data[0].reportId, supportReport.reportId)
    process.stdout.write('Deduplication, stale approval rejection, and changed-description alert passed\n')

    await restartPeerTube(env)
    await waitFor(`${baseUrl}/api/v1/config`, 'Restarted PeerTube')
    const afterRestart = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken,
      body: { items: [ { ...channelReference, digest: changedDigest } ] }
    })
    assert.equal(afterRestart.data[0].status, 'pending')
    await new Promise(resolve => setTimeout(resolve, 3500))
    assert.equal((await messagesWithSubject(mailUrl, alertSubject)).length, 2)
    const report = await request(baseUrl, `${reviewRoute}/report`, {
      method: 'POST', token: adminToken,
      body: { ...channelReference, expectedDigest: changedDigest }
    })
    assert.ok(Number.isSafeInteger(report.reportId))
    assert.equal(report.alreadyReported, false)
    const duplicateReport = await request(baseUrl, `${reviewRoute}/report`, {
      method: 'POST', token: adminToken,
      body: { ...channelReference, expectedDigest: changedDigest }
    })
    assert.deepEqual(duplicateReport, { reportId: report.reportId, alreadyReported: true })
    const reported = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken,
      body: { items: [ { ...channelReference, digest: changedDigest } ] }
    })
    assert.equal(reported.data[0].reportId, report.reportId)
    process.stdout.write('Restart persistence and one native moderation-queue report passed\n')

    const ordinaryAccount = await request(baseUrl, `/api/v1/accounts/${username}`)
    const staffAccount = await request(baseUrl, '/api/v1/accounts/root')
    assert.ok(Number.isSafeInteger(ordinaryAccount.id))
    assert.ok(Number.isSafeInteger(staffAccount.id))
    const accountDescription = 'Later account edit: https://example.invalid/account-private-path'
    await request(baseUrl, '/api/v1/users/me', {
      method: 'PUT', token: userToken, body: { description: accountDescription }
    })
    await request(baseUrl, '/api/v1/users/me', {
      method: 'PUT', token: adminToken,
      body: { description: 'Staff test: https://example.invalid/staff-private-path' }
    })
    await request(baseUrl, `${reviewRoute}/subject`, {
      method: 'POST', token: adminToken, expectStatus: 403,
      body: { kind: 'account', id: staffAccount.id }
    })
    await request(baseUrl, `${reviewRoute}/report`, {
      method: 'POST', token: adminToken, expectStatus: 403,
      body: { kind: 'account', id: staffAccount.id,
        expectedDigest: descriptionDigest('Staff test: https://example.invalid/staff-private-path') }
    })
    process.stdout.write('Waiting for the first scheduled sweep of post-registration account edits (up to 6 minutes)\n')
    await waitUntil(async () => {
      const current = await messagesWithSubject(mailUrl, alertSubject)
      return current.length === 3 ? current : null
    }, 'Scheduled account-edit alert', 6 * 60 * 1000)
    const sweepStatus = await request(baseUrl, monitorRoute, { method: 'POST', token: adminToken })
    assert.ok(sweepStatus.lastSuccess)
    assert.ok(sweepStatus.lastSuccess.accountsChecked >= 1)
    const finalAlerts = await messagesWithSubject(mailUrl, alertSubject)
    assert.equal(finalAlerts.length, 3, 'Staff description must not trigger an alert')
    const accountAlert = await request(mailUrl,
      `/api/v1/message/${encodeURIComponent(finalAlerts[0].ID || finalAlerts[0].id)}`)
    assert.ok(!JSON.stringify(accountAlert).includes('account-private-path'))
    assert.ok(!JSON.stringify(accountAlert).includes('staff-private-path'))
    const accountStatus = await request(baseUrl, `${reviewRoute}/status`, {
      method: 'POST', token: adminToken,
      body: { items: [ { kind: 'account', id: ordinaryAccount.id, digest: descriptionDigest(accountDescription) } ] }
    })
    assert.equal(accountStatus.data[0].status, 'pending')
    process.stdout.write('Scheduled account edit detection, staff exclusion, and private alert content passed\n')
    await checkInstalledPage({ baseUrl, password: env.PLR_TEST_ROOT_PASSWORD, expectedHandle: channelName, expectedSupport: true,
      emailEnabled: true })
    process.stdout.write('Stock PeerTube review page scanned at phone and desktop widths in both color schemes\n')

    assert.deepEqual(await savedReviewKeys(env, 'channel', channel.id), [
      `review-v1-channel-${channel.id}`, `native-report-v1-channel-${channel.id}`, `monitor-seen:channel:${channel.id}`,
      `review-v1-channel-support-${channel.id}`, `native-report-v1-channel-support-${channel.id}`, `monitor-seen:channel-support:${channel.id}`
    ])
    await request(baseUrl, `/api/v1/video-channels/${channelName}`, {
      method: 'DELETE', token: userToken, expectStatus: 204
    })
    await waitUntil(async () => (await savedReviewKeys(env, 'channel', channel.id)).length === 0,
      'Deleted channel review records')

    await request(baseUrl, `${reviewRoute}/approve`, {
      method: 'POST', token: adminToken,
      body: { kind: 'account', id: ordinaryAccount.id, expectedDigest: descriptionDigest(accountDescription) }
    })
    const secondChannelName = `revdelete${randomBytes(4).toString('hex')}`
    await request(baseUrl, '/api/v1/video-channels', {
      method: 'POST', token: userToken,
      body: { name: secondChannelName, displayName: 'Deletion test channel', description: 'No external link' }
    })
    const secondChannel = await request(baseUrl, `/api/v1/video-channels/${secondChannelName}`)
    await request(baseUrl, `${reviewRoute}/approve`, {
      method: 'POST', token: adminToken,
      body: { kind: 'channel', id: secondChannel.id, expectedDigest: descriptionDigest('No external link') }
    })
    assert.ok((await savedReviewKeys(env, 'account', ordinaryAccount.id)).length >= 2)
    assert.deepEqual(await savedReviewKeys(env, 'channel', secondChannel.id), [ `review-v1-channel-${secondChannel.id}` ])
    await request(baseUrl, '/api/v1/users/me', { method: 'DELETE', token: userToken, expectStatus: 204 })
    await waitUntil(async () => (await savedReviewKeys(env, 'account', ordinaryAccount.id)).length === 0 &&
      (await savedReviewKeys(env, 'channel', secondChannel.id)).length === 0, 'Deleted user review records')
    process.stdout.write('Stock PeerTube channel and user deletion hooks cleared saved review records\n')
  } catch (error) {
    if (started) {
      await runCompose([ 'ps', '-a' ], env).catch(() => {})
      const logs = await runComposeCapture([ 'logs', '--no-color', '--tail', '120', 'peertube' ], env).catch(() => '')
      const codes = [ 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT',
        'ENOMEM', 'ENOSPC', 'EACCES', 'EHOSTUNREACH' ].filter(code => logs.includes(code))
      process.stderr.write(`PeerTube diagnostic codes: ${codes.join(', ') || 'none found'}\n`)
    }
    throw error
  } finally {
    await runCompose([ 'down', '--volumes', '--remove-orphans' ], env)
  }
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
