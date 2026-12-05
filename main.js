'use strict'

const { findHttpHosts } = require('./lib/links')
const { descriptionDigest, isDigest, reportKey, reportedAbuseId, reviewKey, reviewState, validField, validReference } = require('./lib/reviews')
const { descriptionSignals } = require('./lib/signals')
const { createMonitor } = require('./lib/monitor')
const { createTelegramAlerts } = require('./lib/telegram-alerts')
const { hasDestination } = require('./lib/alert-settings')
const { createDeletionCleanup } = require('./lib/deletion-cleanup')

let activeMonitor
let activeDeletionCleanup
let activeTelegram

function safeErrorName (error) {
  return typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)
    ? error.name : 'Error'
}

function reviewText (kind, field, profile) {
  return kind === 'channel' && field === 'support' ? profile.support : profile.description
}

async function register ({ registerHook, registerPrimaryHandler, registerSetting, settingsManager, storageManager, getRouter, peertubeHelpers }) {
  activeMonitor?.stop()
  activeDeletionCleanup?.stop()
  activeTelegram?.stop()
  const telegram = createTelegramAlerts({
    settingsManager, storageManager, logger: peertubeHelpers.logger,
    webserverUrl: () => peertubeHelpers.config.getWebserverUrl()
  })
  activeTelegram = telegram
  const monitor = createMonitor({ peertubeHelpers, settingsManager, storageManager,
    alertTransports: [ telegram.transport ] })
  telegram.setCallbacks(monitor.currentPendingFinding, monitor.completeDelivery)
  activeMonitor = monitor
  const logger = peertubeHelpers.logger
  const deletionCleanup = createDeletionCleanup({
    database: peertubeHelpers.database, storageManager, logger,
    onDeleted: async (kind, id) => {
      await monitor.forgetDeletedSubject(kind, id)
      await telegram.forgetSubject(kind, id)
    }
  })
  activeDeletionCleanup = deletionCleanup
  const seen = new Set()
  const reportsInFlight = new Set()
  const maxSeen = 5000
  const serverConfig = await peertubeHelpers.config.getServerConfig()
  const majorVersion = Number.parseInt(serverConfig.serverVersion, 10)
  const supportsAccountGetHook = Number.isSafeInteger(majorVersion) && majorVersion >= 9
  const supportsActorHtmlHook = supportsAccountGetHook && process.env.PEERTUBE_PROFILE_LINK_REVIEW_EXPERIMENTAL_HTML_HOOK === '1'
  const isPrimary = typeof peertubeHelpers.server?.getProcessRole !== 'function' ||
    peertubeHelpers.server.getProcessRole() === 'primary'
  const canCallPrimary = supportsAccountGetHook && typeof registerPrimaryHandler === 'function' &&
    typeof peertubeHelpers.server?.callPrimary === 'function'

  if (canCallPrimary) {
    registerPrimaryHandler({
      name: 'review-channel-description',
      handler: ({ id, digest, supportDigest } = {}) => ({ scheduled: monitor.scheduleChannelByDigest(id, digest, supportDigest) })
    })
    registerPrimaryHandler({
      name: 'forget-deleted-profiles',
      handler: ({ subjects } = {}) => {
        if (!Array.isArray(subjects) || subjects.length > 100) return { scheduled: 0 }
        return { scheduled: subjects.filter(({ kind, id } = {}) => deletionCleanup.schedule(kind, id)).length }
      }
    })
  }

  registerSetting({
    name: 'review-page',
    label: 'Profile link review',
    type: 'html',
    html: '<p>Open the <a href="/my-account/p/profile-link-review">profile link review page</a> to scan local accounts and channels.</p>'
  })

  registerSetting({
    name: 'review-sweep-minutes',
    label: 'Check changed profiles for review signals',
    type: 'select',
    options: [
      { label: 'Off (default)', value: '0' },
      { label: 'Every 5 minutes', value: '5' },
      { label: 'Every 15 minutes', value: '15' },
      { label: 'Every hour', value: '60' }
    ],
    default: '0',
    descriptionHTML: 'Off by default. Checks later edits to local account and channel descriptions and channel Support text; existing text is not emailed when enabled. Set an alert address first if you want emails. Longer intervals reduce database work.',
    private: true
  })

  // PeerTube uses registered defaults when a setting has no saved value.
  // Derive the new switches from older installations' destinations without
  // writing to the saved settings during plugin registration.
  const [ legacyEmail, legacyTelegramToken, legacyTelegramChat ] = await Promise.all([
    settingsManager.getSetting('review-alert-email'),
    settingsManager.getSetting('review-telegram-bot-token'),
    settingsManager.getSetting('review-telegram-chat-id')
  ])

  registerSetting({
    name: 'review-email-enabled',
    label: 'Email alerts',
    type: 'input-checkbox',
    default: hasDestination(legacyEmail),
    descriptionHTML: 'Send new review findings by email when an address is set. Scheduled checks work independently.',
    private: true
  })

  registerSetting({
    name: 'review-alert-email',
    label: 'Send review emails to',
    type: 'input',
    default: '',
    descriptionHTML: 'Save a valid address before starting checks if you want emails from the start. Checks made without an address do not create an email backlog. PeerTube mail delivery must also work. Alerts link to the review page and omit profile text.',
    private: true
  })

  registerSetting({
    name: 'review-telegram-enabled',
    label: 'Telegram alerts',
    type: 'input-checkbox',
    default: hasDestination(legacyTelegramToken) && hasDestination(legacyTelegramChat),
    descriptionHTML: 'Send new review findings to a private Telegram chat when the bot and chat ID are set. Scheduled checks work independently.',
    private: true
  })

  registerSetting({
    name: 'review-telegram-bot-token',
    label: 'Telegram bot token',
    type: 'input-password', default: '', private: true,
    descriptionHTML: 'Create a bot with BotFather and keep this token private. Add the bot to your private review chat before sending a test alert.'
  })

  registerSetting({
    name: 'review-telegram-chat-id',
    label: 'Telegram review chat ID',
    type: 'input', default: '', private: true,
    descriptionHTML: 'Enter the numeric private chat or group ID, including a leading minus sign for groups. Alerts contain signal types and a link to the admin review page, without profile text.'
  })

  if (supportsActorHtmlHook) {
    registerSetting({
      name: 'profile-html-mode',
      label: 'Profile HTML response (requires custom PeerTube hook)',
      type: 'select',
      options: [
        { label: 'Observe only (default)', value: 'observe' },
        { label: 'Return 404 for pending HTTP(S) links changed after activation', value: 'enforce' },
        { label: 'Return 404 for pending HTTP(S) links, email and phone changed after activation', value: 'enforce-contact' }
      ],
      default: 'observe',
      private: true
    })
  }

  const activationKey = 'html-enforcement-activated-at'
  settingsManager.onSettingsChange(async settings => {
    if (supportsActorHtmlHook) {
      if (settings['profile-html-mode'] === 'enforce' || settings['profile-html-mode'] === 'enforce-contact') {
        const current = await storageManager.getData(activationKey)
        if (!Number.isFinite(Date.parse(current))) {
          await storageManager.storeData(activationKey, new Date().toISOString())
          logger.info('Profile HTML enforcement activated')
        }
      } else {
        await storageManager.deleteData(activationKey)
      }
    }
    if (isPrimary) {
      await monitor.configure(settings)
      telegram.poke()
    }
  })

  const router = getRouter()
  async function requireAdmin (req, res, next) {
    try {
      const user = await peertubeHelpers.user.getAuthUser(res)
      if (!user) return res.status(401).json({ error: 'Authentication required' })
      if (user.role !== 0) return res.status(403).json({ error: 'Administrator required' })
      res.locals.profileLinkReviewAdminId = user.id
      return next()
    } catch (error) {
      logger.error('Cannot authenticate profile review request', { errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Authentication unavailable' })
    }
  }

  router.post('/review/monitor-status', requireAdmin, async (req, res) => {
    try {
      return res.json({ ...await monitor.status(), telegram: await telegram.status() })
    } catch (error) {
      logger.error('Cannot read profile monitor status', { errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Monitor status unavailable' })
    }
  })

  router.post('/review/test-email', requireAdmin, async (req, res) => {
    try {
      const emailResult = await monitor.sendTestEmail()
      const { statusCode, ...result } = emailResult
      return res.status(statusCode).json(result)
    } catch (error) {
      logger.error('Cannot process profile review test email', { errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Test email unavailable. Check PeerTube logs.' })
    }
  })

  router.post('/review/test-telegram', requireAdmin, async (req, res) => {
    try {
      const { statusCode, ...result } = await telegram.sendTest()
      return res.status(statusCode).json(result)
    } catch (error) {
      logger.error('Cannot process Telegram test alert', { errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Telegram test unavailable. Check PeerTube logs.' })
    }
  })

  router.post('/review/subject', requireAdmin, async (req, res) => {
    const { kind, id, field = 'description' } = req.body || {}
    if (!validReference(kind, id) || !validField(kind, field)) return res.status(400).json({ error: 'Invalid profile reference' })

    const sql = kind === 'account'
      ? 'SELECT a."name" AS "handle", a."description", u."id" AS "userId", u."role" FROM "account" a ' +
        'JOIN "user" u ON u."id" = a."userId" JOIN "actor" x ON x."accountId" = a."id" ' +
        'WHERE a."id" = $id AND x."serverId" IS NULL'
      : 'SELECT c."name" AS "handle", c."description", c."support", u."id" AS "userId", u."role" FROM "videoChannel" c ' +
        'JOIN "account" a ON a."id" = c."accountId" JOIN "user" u ON u."id" = a."userId" ' +
        'JOIN "actor" x ON x."videoChannelId" = c."id" WHERE c."id" = $id AND x."serverId" IS NULL'
    try {
      const rows = await peertubeHelpers.database.query(sql, { type: 'SELECT', bind: { id } })
      if (rows.length !== 1) return res.status(404).json({ error: 'Local profile not found' })
      const profile = rows[0]
      if (profile.role !== 2) return res.status(403).json({ error: 'Staff profiles are excluded from alerts' })
      return res.json({ item: { kind, id, handle: profile.handle, description: reviewText(kind, field, profile) || '', userId: profile.userId } })
    } catch (error) {
      logger.error('Cannot load focused profile review', { kind, id, errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Profile review unavailable' })
    }
  })

  router.post('/review/status', requireAdmin, async (req, res) => {
    const items = req.body?.items
    if (!Array.isArray(items) || items.length > 100 ||
        items.some(item => !validReference(item?.kind, item?.id) || !validField(item?.kind, item?.field) || !isDigest(item?.digest))) {
      return res.status(400).json({ error: 'Invalid review items' })
    }
    try {
      const data = await Promise.all(items.map(async item => {
        const [ stored, report ] = await Promise.all([
          storageManager.getData(reviewKey(item.kind, item.id, item.field)),
          storageManager.getData(reportKey(item.kind, item.id, item.field))
        ])
        return { status: reviewState(stored, item.digest), reportId: reportedAbuseId(report, item.digest) }
      }))
      return res.json({ data })
    } catch (error) {
      logger.error('Cannot read profile review state', { errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Review state unavailable' })
    }
  })

  router.post('/review/activity', requireAdmin, async (req, res) => {
    const userIds = req.body?.userIds
    if (!Array.isArray(userIds) || userIds.length > 100 ||
        userIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
      return res.status(400).json({ error: 'Invalid user references' })
    }
    if (userIds.length === 0) return res.json({ data: [] })

    const sql = 'SELECT u."id" AS "userId", ' +
      '(SELECT COUNT(v."id") FROM "video" v ' +
      'JOIN "videoChannel" c ON c."id" = v."channelId" ' +
      'JOIN "account" a ON a."id" = c."accountId" WHERE a."userId" = u."id") AS "videosCount", ' +
      '(SELECT COUNT(vc."id") FROM "videoComment" vc ' +
      'JOIN "account" a ON a."id" = vc."accountId" WHERE a."userId" = u."id") AS "commentsCount" ' +
      'FROM "user" u WHERE u."id" = ANY($userIds::integer[])'
    try {
      const rows = await peertubeHelpers.database.query(sql, {
        type: 'SELECT', bind: { userIds: [ ...new Set(userIds) ] }
      })
      const count = value => {
        if (value === null || value === undefined) return null
        const parsed = Number(value)
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
      }
      return res.json({ data: rows.map(row => ({
        userId: row.userId,
        videosCount: count(row.videosCount),
        commentsCount: count(row.commentsCount)
      })) })
    } catch (error) {
      logger.error('Cannot read profile owner activity', { errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Activity counts unavailable' })
    }
  })

  async function changeReview (req, res, decision) {
    const { kind, id, field = 'description', expectedDigest } = req.body || {}
    if (!validReference(kind, id) || !validField(kind, field) || !isDigest(expectedDigest)) {
      return res.status(400).json({ error: 'Invalid profile reference' })
    }
    const sql = kind === 'account'
      ? 'SELECT a."description" FROM "account" a JOIN "actor" x ON x."accountId" = a."id" ' +
        'WHERE a."id" = $id AND a."userId" IS NOT NULL AND x."serverId" IS NULL'
      : 'SELECT c."description", c."support" FROM "videoChannel" c JOIN "actor" x ON x."videoChannelId" = c."id" ' +
        'WHERE c."id" = $id AND x."serverId" IS NULL'
    try {
      const rows = await peertubeHelpers.database.query(sql, { type: 'SELECT', bind: { id } })
      if (rows.length !== 1) return res.status(404).json({ error: 'Local profile not found' })
      const currentDigest = descriptionDigest(reviewText(kind, field, rows[0]))
      if (currentDigest !== expectedDigest) return res.status(409).json({ error: 'Profile text changed; rescan before changing review' })
      const key = reviewKey(kind, id, field)
      if (decision === 'clear') {
        const stored = await storageManager.getData(key)
        if (reviewState(stored, currentDigest) !== 'flagged') return res.status(409).json({ error: 'Manual flag changed; rescan' })
        await storageManager.deleteData(key)
        logger.info('Manual profile flag cleared', { kind, id, field, reviewerId: res.locals.profileLinkReviewAdminId })
        return res.json({ status: 'pending' })
      }

      const reviewedAt = new Date().toISOString()
      const reviewedBy = res.locals.profileLinkReviewAdminId
      await storageManager.storeData(key, decision === 'approve'
        ? { status: 'approved', digest: currentDigest, approvedAt: reviewedAt, approvedBy: reviewedBy }
        : { status: 'flagged', digest: currentDigest, flaggedAt: reviewedAt, flaggedBy: reviewedBy })
      logger.info(decision === 'approve' ? 'Profile text approved' : 'Profile text manually flagged', {
        kind, id, field, reviewerId: reviewedBy
      })
      return res.json({ status: decision === 'approve' ? 'approved' : 'flagged' })
    } catch (error) {
      logger.error('Cannot change profile review', { kind, id, field, decision, errorName: safeErrorName(error) })
      return res.status(500).json({ error: 'Review update unavailable' })
    }
  }

  router.post('/review/approve', requireAdmin, (req, res) => changeReview(req, res, 'approve'))
  router.post('/review/flag', requireAdmin, (req, res) => changeReview(req, res, 'flag'))
  router.post('/review/clear', requireAdmin, (req, res) => changeReview(req, res, 'clear'))

  router.post('/review/report', requireAdmin, async (req, res) => {
    const { kind, id, field = 'description', expectedDigest } = req.body || {}
    if (!validReference(kind, id) || !validField(kind, field) || !isDigest(expectedDigest)) {
      return res.status(400).json({ error: 'Invalid profile reference' })
    }
    const key = reportKey(kind, id, field)
    if (reportsInFlight.has(key)) return res.status(409).json({ error: 'Report already in progress' })
    reportsInFlight.add(key)
    let reportRequestStarted = false
    try {
      const sql = kind === 'account'
        ? 'SELECT a."description", a."id" AS "ownerAccountId", u."role" FROM "account" a ' +
          'JOIN "user" u ON u."id" = a."userId" JOIN "actor" x ON x."accountId" = a."id" ' +
          'WHERE a."id" = $id AND x."serverId" IS NULL'
        : 'SELECT c."description", c."support", c."name", a."id" AS "ownerAccountId", u."role" FROM "videoChannel" c ' +
          'JOIN "account" a ON a."id" = c."accountId" JOIN "user" u ON u."id" = a."userId" ' +
          'JOIN "actor" x ON x."videoChannelId" = c."id" WHERE c."id" = $id AND x."serverId" IS NULL'
      const rows = await peertubeHelpers.database.query(sql, { type: 'SELECT', bind: { id } })
      if (rows.length !== 1) return res.status(404).json({ error: 'Local profile not found' })
      const profile = rows[0]
      if (profile.role !== 2) return res.status(403).json({ error: 'Staff profiles cannot be reported here' })
      const currentText = reviewText(kind, field, profile)
      const currentDigest = descriptionDigest(currentText)
      if (currentDigest !== expectedDigest) return res.status(409).json({ error: 'Profile text changed; rescan before reporting' })
      const existingId = reportedAbuseId(await storageManager.getData(key), currentDigest)
      if (existingId) return res.json({ reportId: existingId, alreadyReported: true })

      const review = await storageManager.getData(reviewKey(kind, id, field))
      const state = reviewState(review, currentDigest)
      if (state === 'approved') return res.status(409).json({ error: 'Reviewed text is approved; flag it before reporting' })
      const signals = descriptionSignals(currentText)
      if (signals.length === 0 && state !== 'flagged') {
        return res.status(409).json({ error: 'Flag this text before reporting it' })
      }

      const authorization = req.headers?.authorization
      if (typeof authorization !== 'string' || !/^Bearer [^\s]+$/i.test(authorization)) {
        return res.status(401).json({ error: 'Sign in again before reporting' })
      }
      const signalLabels = { link: 'HTTP(S) link', domain: 'bare domain', email: 'email address', phone: 'phone number' }
      const clues = signals.length ? signals.map(signal => signalLabels[signal]).join(', ') : 'manual flag'
      const subject = kind === 'account' ? 'account description' :
        `channel /c/${profile.name} ${field === 'support' ? 'Support text' : 'description'}`
      const reason = `Profile link review: ${clues} in ${subject}. Check the current ${field === 'support' ? 'Support text' : 'description'} before acting.`
      reportRequestStarted = true
      const response = await fetch(new URL('/api/v1/abuses', peertubeHelpers.config.getWebserverUrl()), {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason, predefinedReasons: [ 'spamOrMisleading' ], account: { id: profile.ownerAccountId } })
      })
      if (!response.ok) {
        logger.error('PeerTube native report API returned an error', { kind, id, field, httpStatus: response.status })
        const status = [ 400, 401, 403, 429 ].includes(response.status) ? response.status : 502
        return res.status(status).json(status === 502
          ? { error: 'PeerTube did not confirm the report. Check the moderation queue before retrying.', outcomeUnknown: true }
          : { error: `PeerTube report API returned ${response.status}` })
      }
      const reportId = (await response.json())?.abuse?.id
      if (!Number.isSafeInteger(reportId) || reportId < 1) throw new Error('InvalidReportResponse')
      logger.info('Native profile report created', { kind, id, field, reportId, reporterId: res.locals.profileLinkReviewAdminId })
      try {
        await storageManager.storeData(key, {
          digest: currentDigest, abuseId: reportId, reportedAt: new Date().toISOString(),
          reportedBy: res.locals.profileLinkReviewAdminId
        })
      } catch (error) {
        logger.error('Cannot remember native profile report', { kind, id, field, reportId, errorName: safeErrorName(error) })
        return res.json({ reportId, trackingUnavailable: true })
      }
      return res.json({ reportId, alreadyReported: false })
    } catch (error) {
      logger.error('Cannot create native profile report', { kind, id, field, errorName: safeErrorName(error) })
      return reportRequestStarted
        ? res.status(502).json({ error: 'PeerTube did not confirm the report. Check the moderation queue before retrying.', outcomeUnknown: true })
        : res.status(500).json({ error: 'Could not prepare PeerTube report; no report request was sent.', outcomeUnknown: false })
    } finally {
      reportsInFlight.delete(key)
    }
  })

  function observe (kind, entity) {
    if (!entity || typeof entity !== 'object') return
    if (entity.isLocal === false) return
    const id = entity.id
    if (!Number.isSafeInteger(id)) return
    for (const field of kind === 'channel' ? [ 'description', 'support' ] : [ 'description' ]) {
      const hosts = findHttpHosts(entity[field])
      if (hosts.length === 0) continue
      const key = `${kind}:${id}:${field}:${hosts.join(',')}`
      if (seen.has(key)) continue
      if (seen.size >= maxSeen) seen.clear()
      seen.add(key)

      // Never log the text or complete URL: paths and query strings may contain secrets.
      logger.info('Profile link observed', { kind, id, field, hostCount: hosts.length })
    }
  }

  if (supportsAccountGetHook) {
    registerHook({
      target: 'filter:api.account.get.result',
      handler: account => {
        // The formatted account has userId only for a local user account.
        if (Number.isSafeInteger(account?.userId)) observe('account', account)
        return account
      }
    })
  }

  registerHook({
    target: 'filter:api.video-channel.get.result',
    handler: channel => {
      if (channel?.Actor?.isLocal?.()) observe('channel', channel)
      return channel
    }
  })

  registerHook({
    target: 'action:api.video-channel.created',
    handler: ({ videoChannel }) => {
      observe('channel', videoChannel)
      scheduleChannelReview(videoChannel)
    }
  })

  registerHook({
    target: 'action:api.video-channel.updated',
    handler: ({ videoChannel }) => {
      observe('channel', videoChannel)
      scheduleChannelReview(videoChannel)
    }
  })

  function scheduleDeletedSubjects (subjects) {
    const valid = subjects.filter(({ kind, id }) => validReference(kind, id))
    for (let offset = 0; offset < valid.length; offset += 100) {
      const batch = valid.slice(offset, offset + 100)
      if (canCallPrimary) {
        peertubeHelpers.server.callPrimary({
          name: 'forget-deleted-profiles', payload: { subjects: batch }
        }).catch(error => logger.error('Cannot forward deleted profile cleanup to primary process', {
          count: batch.length, errorName: safeErrorName(error)
        }))
      } else if (isPrimary) {
        for (const { kind, id } of batch) deletionCleanup.schedule(kind, id)
      } else {
        logger.error('PeerTube primary deletion cleanup forwarding is unavailable', { count: batch.length })
      }
    }
  }

  registerHook({
    target: 'action:api.video-channel.deleted',
    handler: ({ videoChannel } = {}) => {
      scheduleDeletedSubjects([ { kind: 'channel', id: videoChannel?.id } ])
    }
  })

  registerHook({
    target: 'action:api.user.deleted',
    handler: ({ user } = {}) => {
      const account = user?.Account
      if (!validReference('account', account?.id) || !Array.isArray(account.VideoChannels)) {
        logger.error('Deleted user hook omitted account or channels', { userId: user?.id })
        return
      }
      scheduleDeletedSubjects([
        { kind: 'account', id: account.id },
        ...account.VideoChannels.map(channel => ({ kind: 'channel', id: channel.id }))
      ])
    }
  })

  function scheduleChannelReview (videoChannel) {
    if (!Number.isSafeInteger(videoChannel?.id) || videoChannel.id < 1) return
    if (canCallPrimary) {
      peertubeHelpers.server.callPrimary({
        name: 'review-channel-description',
        payload: {
          id: videoChannel.id,
          digest: descriptionDigest(videoChannel.description),
          supportDigest: descriptionDigest(videoChannel.support)
        }
      }).catch(error => logger.error('Cannot forward channel review signal to primary process', {
        id: videoChannel.id,
        errorName: safeErrorName(error)
      }))
    } else if (isPrimary) {
      monitor.scheduleChannel(videoChannel)
    } else {
      logger.error('PeerTube primary channel forwarding is unavailable', { id: videoChannel.id })
    }
  }

  async function filterActorHtml (allowed, actor) {
    if (allowed === false || actor?.isLocal !== true || typeof actor.description !== 'string' || !actor.description.trim()) return allowed
    if (!validReference(actor.actorType, actor.actorId)) return allowed

    try {
      const mode = await settingsManager.getSetting('profile-html-mode')
      if (mode !== 'observe' && mode !== 'enforce' && mode !== 'enforce-contact') return allowed
      if (mode === 'observe') return allowed

      let activatedAt = await storageManager.getData(activationKey)
      if (!Number.isFinite(Date.parse(activatedAt))) {
        activatedAt = new Date().toISOString()
        await storageManager.storeData(activationKey, activatedAt)
        logger.info('Profile HTML enforcement activated')
      }

      const currentDigest = descriptionDigest(actor.description)
      const stored = await storageManager.getData(reviewKey(actor.actorType, actor.actorId))
      const state = reviewState(stored, currentDigest)
      if (state === 'approved') return allowed
      const signals = descriptionSignals(actor.description)
      const updatedAt = new Date(actor.updatedAt).getTime()
      const automatic = Number.isFinite(updatedAt) && updatedAt >= new Date(activatedAt).getTime() &&
        (signals.includes('link') || (mode === 'enforce-contact' && (signals.includes('email') || signals.includes('phone'))))
      if (state !== 'flagged' && !automatic) return allowed

      const ownerSql = actor.actorType === 'account'
        ? 'SELECT u."role" FROM "user" u JOIN "account" a ON a."userId" = u."id" WHERE a."id" = $id'
        : 'SELECT u."role" FROM "user" u JOIN "account" a ON a."userId" = u."id" ' +
          'JOIN "videoChannel" c ON c."accountId" = a."id" WHERE c."id" = $id'
      const owners = await peertubeHelpers.database.query(ownerSql, { type: 'SELECT', bind: { id: actor.actorId } })
      if (owners.length !== 1 || owners[0].role !== 2) return allowed

      const key = `html-404:${actor.actorType}:${actor.actorId}:${currentDigest}`
      if (!seen.has(key)) {
        if (seen.size >= maxSeen) seen.clear()
        seen.add(key)
        logger.info('Pending profile HTML returned 404', {
          actorType: actor.actorType,
          actorId: actor.actorId,
          reason: state === 'flagged' ? 'manual' : signals.includes('link') ? 'link' : 'contact'
        })
      }
      return false
    } catch (error) {
      logger.error('Cannot evaluate profile HTML review state', {
        actorType: actor.actorType,
        actorId: actor.actorId,
        errorName: safeErrorName(error)
      })
      return allowed
    }
  }

  if (supportsActorHtmlHook) {
    registerHook({ target: 'filter:html.client.actor.allowed.result', handler: filterActorHtml })
  } else {
    logger.info('Profile HTML hook disabled; review-only mode', { serverVersion: serverConfig.serverVersion })
  }
  if (isPrimary) {
    await monitor.start()
    await telegram.start()
  }
}

async function unregister () {
  activeMonitor?.stop()
  activeMonitor = undefined
  activeTelegram?.stop()
  activeTelegram = undefined
  activeDeletionCleanup?.stop()
  activeDeletionCleanup = undefined
}

module.exports = { register, unregister }
