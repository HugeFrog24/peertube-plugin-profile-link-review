// PeerTube imports this content-hashed file as an ES module and calls register().
const PROFILE_LINK_URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`\\]+/gi
const SCHEME_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`\\]+/gi
const EMAIL_GLOBAL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const BARE_DOMAIN_PATTERN = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,59}|[a-z]{2,63}))(?![a-z0-9_-])(?::\d{1,5})?(?:[/?#][^\s<>"'`\\]*)?/gi
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i
const PHONE_PATTERN = /(?:\+\d[\d(). \t-]{5,40}\d|\b(?:call|phone|tel|sms|whatsapp|text)\s*:?\s*\+?\d[\d(). \t-]{5,40}\d)/gi
const SCAN_PROGRESS_DELAY_MS = 1000
const AVATAR_SIZE = 32
const SESSION_PAGE_SIZE = 100
const MAX_SESSION_PAGES = 2

function avatarFileUrl (avatars) {
  if (!Array.isArray(avatars)) return ''
  const images = avatars.filter(image => Number.isFinite(image?.width) && image.width > 0 &&
    typeof image.fileUrl === 'string' &&
    (/^https?:\/\//i.test(image.fileUrl) || /^\/(?!\/)/.test(image.fileUrl)))
  const largeEnough = images.filter(image => image.width >= AVATAR_SIZE)
  const selected = largeEnough.length
    ? largeEnough.reduce((smallest, image) => image.width < smallest.width ? image : smallest)
    : images.reduce((largest, image) => !largest || image.width > largest.width ? image : largest, null)
  return selected?.fileUrl || ''
}

function profileLinkHosts (value) {
  if (typeof value !== 'string') return []
  const hosts = new Set()
  for (const match of value.matchAll(PROFILE_LINK_URL_PATTERN)) {
    const candidate = match[0].replace(/[),.;!?\]}]+$/g, '')
    try {
      const url = new URL(candidate)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
        hosts.add(url.hostname.toLowerCase())
      }
    } catch {
      // Ignore incomplete URLs.
    }
  }
  return [...hosts].sort()
}

function bareDomainReferences (value) {
  if (typeof value !== 'string') return []
  const masked = value
    .replace(SCHEME_URL_PATTERN, match => ' '.repeat(match.length))
    .replace(EMAIL_GLOBAL_PATTERN, match => ' '.repeat(match.length))
  const references = []
  for (const match of masked.matchAll(BARE_DOMAIN_PATTERN)) {
    if (match[1].length > 253) continue
    const text = match[0].replace(/[),.;!?\]}]+$/g, '')
    references.push({ host: match[1].toLowerCase(), start: match.index, end: match.index + text.length })
  }
  return references
}

function profileBareDomainHosts (value) {
  return [...new Set(bareDomainReferences(value).map(reference => reference.host))].sort()
}

function profileSignals (value) {
  if (typeof value !== 'string') return []
  const signals = []
  if (profileLinkHosts(value).length) signals.push('link')
  if (profileBareDomainHosts(value).length) signals.push('domain')
  if (EMAIL_PATTERN.test(value)) signals.push('email')
  for (const match of value.matchAll(PHONE_PATTERN)) {
    const digits = match[0].replace(/\D/g, '')
    if (digits.length >= 7 && digits.length <= 15) {
      signals.push('phone')
      break
    }
  }
  return signals
}

function descriptionPreview (value) {
  let redacted = ''
  let cursor = 0
  for (const reference of bareDomainReferences(value)) {
    redacted += value.slice(cursor, reference.start) + '[domain]'
    cursor = reference.end
  }
  redacted += value.slice(cursor)
  return redacted.replace(PROFILE_LINK_URL_PATTERN, '[HTTP(S) link]').replace(/\s+/g, ' ').trim().slice(0, 240)
}

function roleId (role) {
  return typeof role === 'number' ? role : role?.id
}

function isAlertSettingHidden ({ setting, formValues }) {
  if (setting.name === 'review-alert-email') return formValues['review-email-enabled'] !== true
  if (setting.name === 'review-telegram-bot-token' || setting.name === 'review-telegram-chat-id') {
    return formValues['review-telegram-enabled'] !== true
  }
  return false
}

function register ({ registerClientRoute, registerSettingsScript, peertubeHelpers }) {
  registerSettingsScript?.({ isSettingHidden: isAlertSettingHidden })
  registerClientRoute({
    route: 'profile-link-review',
    parentRoute: '/my-account',
    title: 'Profile link review',
    onMount: ({ rootEl }) => mountReview(rootEl, peertubeHelpers)
  })
}

function ownerActivityLabel (activity) {
  const videos = activity?.videosCount
  const comments = activity?.commentsCount
  if (!Number.isSafeInteger(videos) || videos < 0 || !Number.isSafeInteger(comments) || comments < 0) {
    return 'Activity unavailable'
  }
  return `${videos} ${videos === 1 ? 'video' : 'videos'} · ${comments} ${comments === 1 ? 'comment' : 'comments'}`
}

async function latestActiveSession (userId, getJson) {
  if (!Number.isSafeInteger(userId) || userId < 1) throw new Error('Invalid user reference')
  let latest = null
  let inspected = 0
  let total = 0
  for (let page = 0; page < MAX_SESSION_PAGES; page++) {
    const start = page * SESSION_PAGE_SIZE
    const result = await getJson(`/api/v1/users/${userId}/token-sessions?start=${start}&count=${SESSION_PAGE_SIZE}&sort=-createdAt`)
    if (!Array.isArray(result?.data) || result.data.length > SESSION_PAGE_SIZE ||
        !Number.isSafeInteger(result.total) || result.total < 0) {
      throw new Error('Unexpected token sessions response')
    }
    total = result.total
    for (const session of result.data) {
      const activity = Date.parse(session?.lastActivityDate || session?.loginDate)
      const latestActivity = latest ? Date.parse(latest.lastActivityDate || latest.loginDate) : -Infinity
      if (Number.isFinite(activity) && activity > latestActivity) latest = session
    }
    inspected += result.data.length
    if (inspected >= total || result.data.length < SESSION_PAGE_SIZE) break
  }
  return { session: latest, inspected, total }
}

function mountReview (rootEl, peertubeHelpers) {
  const reviewRoute = peertubeHelpers.getBaseRouterRoute() + '/review'
  rootEl.replaceChildren()
  rootEl.classList.add('profile-link-review')
  const heading = document.createElement('h1')
  heading.textContent = 'Profile link review'
  rootEl.append(heading)

  // The core /api/v1/users endpoint also enforces MANAGE_USERS.
  if (roleId(peertubeHelpers.getUser()?.role) !== 0) {
    const denied = document.createElement('p')
    denied.textContent = 'This review page is available to administrators.'
    rootEl.append(denied)
    return
  }

  const description = document.createElement('p')
  description.textContent = 'Review local account and channel descriptions and channel Support text for links and contact details. ' +
    'Decisions record the current text; they do not hide profiles or ban users. ' +
    'Video and comment counts provide context, not a spam score.'
  rootEl.append(description)

  const queueHelp = document.createElement('div')
  queueHelp.className = 'profile-link-review-help-line'
  const queueLabel = document.createElement('span')
  queueLabel.textContent = 'Moderation queue'
  const queueDetails = document.createElement('details')
  queueDetails.className = 'profile-link-review-help'
  const queueSummary = document.createElement('summary')
  queueSummary.textContent = '?'
  queueSummary.setAttribute('aria-label', 'About moderation queue reports')
  const queueExplanation = document.createElement('span')
  queueExplanation.className = 'profile-link-review-help-panel'
  queueExplanation.textContent = 'Sending creates a pending PeerTube account report. For a channel, the report names the channel ' +
    'and attaches to its owner account. Reports submitted by an administrator do not send new-report alerts. ' +
    'Optional email alerts remain separate.'
  queueDetails.append(queueSummary, queueExplanation)
  queueHelp.append(queueLabel, queueDetails)

  const monitorPanel = document.createElement('section')
  monitorPanel.className = 'profile-link-review-monitor'
  const monitorHeading = document.createElement('h2')
  monitorHeading.textContent = 'Alert monitor'
  const monitorSummary = document.createElement('p')
  monitorSummary.className = 'profile-link-review-monitor-summary'
  monitorSummary.textContent = 'Loading monitor status…'
  const monitorCheck = document.createElement('p')
  const monitorEmail = document.createElement('p')
  const monitorTelegram = document.createElement('p')
  const monitorError = document.createElement('p')
  const monitorSetup = document.createElement('p')
  const monitorSettings = document.createElement('a')
  monitorSettings.href = '/admin/settings/plugins/show/peertube-plugin-profile-link-review'
  monitorSettings.className = 'peertube-button-link secondary-button'
  monitorSettings.textContent = 'Configure alerts'
  const monitorRefresh = document.createElement('button')
  monitorRefresh.type = 'button'
  monitorRefresh.className = 'peertube-button secondary-button'
  monitorRefresh.textContent = 'Refresh status'
  const testEmailButton = document.createElement('button')
  testEmailButton.type = 'button'
  testEmailButton.className = 'peertube-button secondary-button'
  testEmailButton.textContent = 'Send test email'
  testEmailButton.disabled = true
  testEmailButton.hidden = true
  const testTelegramButton = document.createElement('button')
  testTelegramButton.type = 'button'
  testTelegramButton.className = 'peertube-button secondary-button'
  testTelegramButton.textContent = 'Send test Telegram alert'
  testTelegramButton.disabled = true
  testTelegramButton.hidden = true
  const monitorActions = document.createElement('div')
  monitorActions.className = 'profile-link-review-monitor-actions'
  monitorActions.append(monitorSettings, monitorRefresh, testEmailButton, testTelegramButton)
  const monitorTestInfo = document.createElement('p')
  const monitorTelegramTestInfo = document.createElement('p')
  const monitorTestResult = document.createElement('p')
  monitorTestResult.setAttribute('aria-live', 'polite')
  monitorPanel.append(monitorHeading, monitorSummary, monitorCheck, monitorEmail, monitorTelegram, monitorError,
    monitorSetup, monitorActions, monitorTestInfo, monitorTelegramTestInfo, monitorTestResult)

  const includeStaffLabel = document.createElement('label')
  includeStaffLabel.className = 'profile-link-review-option'
  const includeStaff = document.createElement('input')
  includeStaff.type = 'checkbox'
  includeStaffLabel.append(includeStaff, document.createTextNode(' Include administrators and moderators'))

  const showAllLabel = document.createElement('label')
  showAllLabel.className = 'profile-link-review-option'
  const showAll = document.createElement('input')
  showAll.type = 'checkbox'
  showAllLabel.append(showAll, document.createTextNode(' Show text without signals'))

  const showApprovedLabel = document.createElement('label')
  showApprovedLabel.className = 'profile-link-review-option'
  const showApproved = document.createElement('input')
  showApproved.type = 'checkbox'
  showApprovedLabel.append(showApproved, document.createTextNode(' Show approved text'))

  const options = document.createElement('div')
  options.className = 'profile-link-review-options'
  options.append(includeStaffLabel, showAllLabel, showApprovedLabel)

  const controls = document.createElement('div')
  controls.className = 'profile-link-review-controls'
  const scanButton = document.createElement('button')
  scanButton.type = 'button'
  scanButton.className = 'peertube-button primary-button'
  scanButton.textContent = 'Scan local profiles'
  const cancelButton = document.createElement('button')
  cancelButton.type = 'button'
  cancelButton.className = 'peertube-button secondary-button'
  cancelButton.textContent = 'Stop scan'
  cancelButton.disabled = true
  controls.append(scanButton, cancelButton)
  rootEl.append(controls)
  rootEl.append(options)

  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  status.textContent = 'Ready to scan.'
  rootEl.append(status)

  const progressSlot = document.createElement('div')
  progressSlot.className = 'profile-link-review-progress-slot'
  const progressLabel = document.createElement('label')
  progressLabel.className = 'profile-link-review-progress-label'
  progressLabel.hidden = true
  const progressText = document.createElement('span')
  const progress = document.createElement('progress')
  progress.max = 1
  progressLabel.append(progressText, progress)
  progressSlot.append(progressLabel)
  rootEl.append(progressSlot)
  rootEl.append(monitorPanel, queueHelp)

  const filterSummary = document.createElement('p')
  filterSummary.className = 'profile-link-review-summary'
  rootEl.append(filterSummary)

  const tableContainer = document.createElement('div')
  tableContainer.className = 'profile-link-review-table-container'
  const table = document.createElement('table')
  table.className = 'profile-link-review-table'
  const header = document.createElement('tr')
  for (const label of [ 'Type', 'Profile', 'Text preview', 'Signals', 'Owner activity', 'Review', 'Session IP' ]) {
    const cell = document.createElement('th')
    cell.textContent = label
    header.append(cell)
  }
  const thead = document.createElement('thead')
  thead.append(header)
  const tbody = document.createElement('tbody')
  table.append(thead, tbody)
  tableContainer.append(table)
  rootEl.append(tableContainer)

  let scanning = false
  let stopRequested = false
  let findings = []
  let focusMode = false
  let progressTimer

  function beginProgress () {
    progressLabel.hidden = true
    progressText.textContent = 'Scanning users'
    progress.removeAttribute('value')
    progressTimer = setTimeout(() => {
      progressTimer = undefined
      if (scanning) progressLabel.hidden = false
    }, SCAN_PROGRESS_DELAY_MS)
  }

  function endProgress () {
    if (progressTimer !== undefined) clearTimeout(progressTimer)
    progressTimer = undefined
    progressLabel.hidden = true
  }

  function countNoun (count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`
  }

  function renderRows () {
    const visible = findings.filter(finding => {
      if (focusMode || finding.reportId) return true
      if (finding.state === 'approved') return showApproved.checked
      return finding.state === 'flagged' || showAll.checked || finding.signals.length > 0
    })
    tbody.replaceChildren(...visible.map(finding => finding.row))
    for (const finding of visible) {
      if (finding.avatarImage && !finding.avatarImage.src) finding.avatarImage.src = finding.avatarUrl
    }
    const approvedHidden = findings.filter(finding => finding.state === 'approved' &&
      !finding.reportId && !showApproved.checked).length
    const noSignalHidden = findings.filter(finding => finding.state !== 'approved' &&
      !finding.reportId && finding.state !== 'flagged' && finding.signals.length === 0 && !showAll.checked).length
    const hiddenSummary = [
      approvedHidden ? `${approvedHidden} approved hidden` : '',
      noSignalHidden ? `${noSignalHidden} without signals hidden` : ''
    ].filter(Boolean).join('; ')
    filterSummary.textContent = focusMode ? (findings.length ? 'Showing the current review text.' : '') : findings.length
      ? `Showing ${visible.length} of ${countNoun(findings.length, 'non-empty text field')}.` +
        (hiddenSummary ? ` ${hiddenSummary}.` : '')
      : ''
  }

  showAll.addEventListener('change', renderRows)
  showApproved.addEventListener('change', renderRows)

  async function getJson (path) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(path, { headers: peertubeHelpers.getAuthHeader() || {} })
      if (response.status === 429 && attempt < 2 && !stopRequested) {
        const seconds = Math.min(30, Math.max(10, Number(response.headers?.get('Retry-After')) || 10))
        status.textContent = `PeerTube rate limit reached; retrying in ${seconds} seconds…`
        await new Promise(resolve => setTimeout(resolve, seconds * 1000))
        continue
      }
      if (!response.ok) throw new Error(`PeerTube API returned ${response.status} for ${path.split('?')[0]}`)
      return response.json()
    }
  }

  async function postJson (path, body) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { ...(peertubeHelpers.getAuthHeader() || {}), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      const error = new Error(typeof body?.error === 'string' ? body.error : `Review API returned ${response.status}`)
      error.httpStatus = response.status
      error.outcomeUnknown = typeof body?.outcomeUnknown === 'boolean' ? body.outcomeUnknown : undefined
      throw error
    }
    return response.json()
  }

  function displayTime (value) {
    return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'never'
  }

  let sendingTestEmail = false
  let sendingTestTelegram = false

  async function refreshMonitorStatus () {
    monitorRefresh.disabled = true
    try {
      const state = await postJson(`${reviewRoute}/monitor-status`, {})
      if (typeof state?.enabled !== 'boolean' || typeof state.emailConfigured !== 'boolean' ||
          typeof state.emailInvalid !== 'boolean' ||
          typeof state.running !== 'boolean' || typeof state.overdue !== 'boolean' ||
          !Number.isSafeInteger(state.intervalMinutes) ||
          (state.lastTestEmailJobQueuedAt !== null && !Number.isFinite(Date.parse(state.lastTestEmailJobQueuedAt))) ||
          (state.nextTestEmailAllowedAt !== null && !Number.isFinite(Date.parse(state.nextTestEmailAllowedAt)))) {
        throw new Error('Unexpected monitor response')
      }
      const latestFailed = state.lastError &&
        (!state.lastSuccess || Date.parse(state.lastError.at) > Date.parse(state.lastSuccess.at))
      monitorSummary.setAttribute('data-state', state.overdue ? 'overdue' : 'normal')
      monitorSummary.textContent = !state.enabled ? 'Scheduled checks are off.'
        : state.overdue && state.running ? 'A check is running, but no check has completed in over two intervals.'
        : state.overdue && latestFailed ? 'Checks are overdue and a monitor error was recorded. Check PeerTube logs.'
        : state.overdue ? 'Checks are overdue: no check completed in over two intervals. Check PeerTube logs.'
        : state.running ? 'Checking changed profiles now.'
        : latestFailed ? `A monitor error was recorded; checks are scheduled every ${state.intervalMinutes} minutes.`
        : `Checking changed profiles every ${state.intervalMinutes} minutes.`
      const backlog = [ state.lastSuccess?.accountBacklog && 'accounts',
        state.lastSuccess?.channelBacklog && 'channels' ].filter(Boolean).join(' and ') || 'none'
      monitorCheck.textContent = state.lastSuccess
        ? `Last completed check: ${displayTime(state.lastSuccess.at)} · ${state.lastSuccess.accountsChecked} accounts, ` +
          `${state.lastSuccess.channelsChecked} channels checked. Backlog: ${backlog}.`
        : state.enabled ? 'No completed check yet.' : ''
      const emailEnabled = state.emailEnabled !== false
      monitorEmail.textContent = !emailEnabled ? 'Email alerts: off.' :
        `Email alerts: ${state.emailInvalid ? 'address invalid; check plugin settings' :
          state.emailConfigured ? 'on' : 'on; add an address in plugin settings'}.` +
        (state.lastEmailJobQueuedAt ? ` Last email job queued: ${displayTime(state.lastEmailJobQueuedAt)}. ` +
          'Queued does not confirm delivery.' : '')
      const telegram = state.telegram || { configured: false, invalid: false, queued: 0 }
      const telegramEnabled = telegram.enabled !== false
      const recentTelegramError = telegram.lastErrorAt &&
        (!telegram.lastAcceptedAt || Date.parse(telegram.lastErrorAt) > Date.parse(telegram.lastAcceptedAt))
      monitorTelegram.textContent = !telegramEnabled ? 'Telegram alerts: off.' :
        `Telegram alerts: ${telegram.invalid ? 'settings incomplete or invalid' :
          telegram.configured ? 'on' : 'on; add a bot token and chat ID in plugin settings'}.` +
        (telegram.queued ? ` ${telegram.queued} alert${telegram.queued === 1 ? '' : 's'} waiting.` : '') +
        (telegram.queued && telegram.nextAttemptAt && Date.parse(telegram.nextAttemptAt) > Date.now()
          ? ` Next attempt: ${displayTime(telegram.nextAttemptAt)}.` : '') +
        (telegram.lastAcceptedAt ? ` Last accepted by Telegram: ${displayTime(telegram.lastAcceptedAt)}.` : '') +
        (recentTelegramError && telegram.lastErrorCode
          ? ` Last send issue: ${telegram.lastErrorCode}. Check PeerTube logs and bot access.` : '') +
        (telegram.discarded ? ` ${telegram.discarded} queued alert${telegram.discarded === 1 ? ' was' : 's were'} discarded after becoming stale or settings changed.` : '')
      monitorError.textContent = state.lastError
        ? `Last monitor error: ${displayTime(state.lastError.at)} (${state.lastError.name}).`
        : ''
      monitorSetup.textContent = state.emailInvalid && !telegram.configured
        ? 'Correct the alert address in plugin settings before relying on email alerts.'
        : telegram.invalid && !state.emailConfigured
          ? 'Correct the Telegram bot token and chat ID in plugin settings before relying on Telegram alerts.'
          : state.enabled && !state.emailConfigured && !telegram.configured
            ? 'Checks run without alerts. Turn on email or Telegram and save a valid destination for future findings; earlier findings are not sent later.'
            : !state.enabled && !state.emailConfigured && !telegram.configured
            ? 'To receive alerts, configure email or Telegram, test delivery, then choose a check interval.'
            : !state.enabled
              ? 'Choose a check interval to monitor later edits. Test your configured alert destination first.'
              : ''
      testEmailButton.hidden = !emailEnabled || !state.emailConfigured
      testTelegramButton.hidden = !telegramEnabled || !telegram.configured
      testEmailButton.disabled = sendingTestEmail || testEmailButton.hidden || Boolean(state.nextTestEmailAllowedAt)
      testTelegramButton.disabled = sendingTestTelegram || testTelegramButton.hidden || Boolean(telegram.nextTestAllowedAt)
      monitorTestInfo.textContent = testEmailButton.hidden ? '' : [
            state.lastTestEmailJobQueuedAt
              ? `Last test email job queued: ${displayTime(state.lastTestEmailJobQueuedAt)}. Check the inbox to confirm delivery.` : '',
            state.nextTestEmailAllowedAt ? `Next test email after ${displayTime(state.nextTestEmailAllowedAt)}.` : ''
          ].filter(Boolean).join(' ')
      monitorTelegramTestInfo.textContent = testTelegramButton.hidden ? '' : [
        telegram.lastTestAcceptedAt ? `Last test accepted by Telegram: ${displayTime(telegram.lastTestAcceptedAt)}.` : '',
        telegram.nextTestAllowedAt ? `Next test Telegram alert after ${displayTime(telegram.nextTestAllowedAt)}.` : ''
      ].filter(Boolean).join(' ')
    } catch (error) {
      monitorSummary.setAttribute('data-state', 'unavailable')
      monitorSummary.textContent = `Monitor status unavailable: ${error.message}`
      monitorCheck.textContent = ''
      monitorEmail.textContent = ''
      monitorTelegram.textContent = ''
      monitorError.textContent = ''
      monitorSetup.textContent = ''
      monitorTestInfo.textContent = ''
      monitorTelegramTestInfo.textContent = ''
      testEmailButton.disabled = true
      testTelegramButton.disabled = true
      testEmailButton.hidden = true
      testTelegramButton.hidden = true
    } finally {
      monitorRefresh.disabled = false
    }
  }

  monitorRefresh.addEventListener('click', refreshMonitorStatus)
  testEmailButton.addEventListener('click', async () => {
    if (sendingTestEmail) return
    sendingTestEmail = true
    testEmailButton.disabled = true
    testEmailButton.textContent = 'Queuing test email…'
    monitorTestResult.textContent = ''
    try {
      const result = await postJson(`${reviewRoute}/test-email`, {})
      if (!Number.isFinite(Date.parse(result.queuedAt))) throw new Error('Unexpected test email response')
      monitorTestResult.textContent = result.trackingUnavailable
        ? 'Test email queued, but its time could not be saved. Check the inbox and wait five minutes before retrying.'
        : 'Test email queued. Check the configured inbox to confirm delivery.'
    } catch (error) {
      monitorTestResult.textContent = `Test email request failed: ${error.message}`
    } finally {
      sendingTestEmail = false
      testEmailButton.textContent = 'Send test email'
      await refreshMonitorStatus()
    }
  })
  testTelegramButton.addEventListener('click', async () => {
    if (sendingTestTelegram) return
    sendingTestTelegram = true
    testTelegramButton.disabled = true
    testTelegramButton.textContent = 'Sending test alert…'
    monitorTestResult.textContent = ''
    try {
      const result = await postJson(`${reviewRoute}/test-telegram`, {})
      if (!Number.isFinite(Date.parse(result.acceptedAt))) throw new Error('Unexpected Telegram test response')
      monitorTestResult.textContent = 'Telegram accepted the test alert. Check the configured chat to confirm receipt.'
    } catch (error) {
      monitorTestResult.textContent = `Telegram test failed: ${error.message}`
    } finally {
      sendingTestTelegram = false
      testTelegramButton.textContent = 'Send test Telegram alert'
      await refreshMonitorStatus()
    }
  })
  void refreshMonitorStatus()

  async function descriptionDigest (description) {
    const bytes = new TextEncoder().encode(typeof description === 'string' ? description : '')
    const result = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return [...new Uint8Array(result)].map(value => value.toString(16).padStart(2, '0')).join('')
  }

  function appendLookup (container, label, ip) {
    if (typeof ip !== 'string' || ip.length === 0) return
    const line = document.createElement('div')
    line.textContent = `${label}: ${ip} `
    for (const [ name, base ] of [
      [ 'IPinfo', 'https://ipinfo.io/' ],
      [ 'AbuseIPDB', 'https://www.abuseipdb.com/check/' ]
    ]) {
      const link = document.createElement('a')
      link.href = base + encodeURIComponent(ip)
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = name
      line.append(link, document.createTextNode(' '))
    }
    container.append(line)
  }

  function addRow (finding) {
    const tr = document.createElement('tr')
    const kind = document.createElement('td')
    kind.textContent = finding.field === 'support' ? 'Channel Support' : finding.kind
    const profile = document.createElement('td')
    const link = document.createElement('a')
    link.href = `/${finding.kind === 'Account' ? 'a' : 'c'}/${encodeURIComponent(finding.handle)}`
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.className = 'profile-link-review-profile-link'
    const avatar = document.createElement('span')
    avatar.className = 'profile-link-review-avatar'
    avatar.setAttribute('aria-hidden', 'true')
    avatar.textContent = [...finding.handle][0]?.toLocaleUpperCase() || '?'
    finding.avatarUrl = avatarFileUrl(finding.avatars)
    if (finding.avatarUrl) {
      const image = document.createElement('img')
      image.alt = ''
      image.width = AVATAR_SIZE
      image.height = AVATAR_SIZE
      image.loading = 'lazy'
      image.decoding = 'async'
      image.addEventListener('error', () => { image.hidden = true })
      avatar.append(image)
      finding.avatarImage = image
    }
    const handle = document.createElement('span')
    handle.textContent = finding.handle
    link.append(avatar, handle)
    profile.append(link)
    const preview = document.createElement('td')
    preview.textContent = descriptionPreview(finding.description)
    const signals = document.createElement('td')
    signals.textContent = finding.signals.length
      ? finding.signals.map(signal => signal === 'link' ? `HTTP(S): ${finding.hosts.join(', ')}`
        : signal === 'domain' ? `Domain: ${finding.bareHosts.join(', ')}` : signal).join('; ')
      : 'None'
    const activityCell = document.createElement('td')
    activityCell.textContent = 'Checking activity…'
    finding.activityCell = activityCell
    const reviewCell = document.createElement('td')
    reviewCell.textContent = 'Checking review state…'
    finding.reviewCell = reviewCell
    const sessionCell = document.createElement('td')
    sessionCell.setAttribute('aria-live', 'polite')
    const lookup = document.createElement('button')
    lookup.type = 'button'
    lookup.className = 'peertube-button secondary-button'
    lookup.textContent = 'Check session IP'
    lookup.addEventListener('click', async () => {
      if (lookup.disabled) return
      lookup.disabled = true
      lookup.textContent = 'Checking…'
      try {
        const { session, inspected, total } = await latestActiveSession(finding.userId, getJson)
        sessionCell.replaceChildren()
        if (total > inspected) {
          const limit = document.createElement('div')
          limit.textContent = `Checked ${inspected} newest active sessions of ${total}. Older sessions may have later activity.`
          sessionCell.append(limit)
        }
        if (!session) {
          const empty = document.createElement('div')
          empty.textContent = total === 0 ? 'No active session available.' : 'No dated session found in those checked.'
          sessionCell.append(empty)
          return
        }
        const lastUsed = document.createElement('div')
        lastUsed.textContent = `${total > inspected ? 'Latest checked activity' : 'Last activity'}: ${session.lastActivityDate || session.loginDate}`
        sessionCell.append(lastUsed)
        appendLookup(sessionCell, 'Last activity IP', session.lastActivityIP)
        if (session.loginIP !== session.lastActivityIP) appendLookup(sessionCell, 'Login IP', session.loginIP)
      } catch (error) {
        lookup.textContent = `IP unavailable (${error.message})`
        lookup.disabled = false
      }
    })
    sessionCell.append(lookup)
    for (const [ cell, label ] of [
      [ kind, 'Type' ], [ profile, 'Profile' ], [ preview, 'Text preview' ],
      [ signals, 'Signals' ], [ activityCell, 'Owner activity' ], [ reviewCell, 'Review' ], [ sessionCell, 'Session IP' ]
    ]) cell.setAttribute('data-label', label)
    tr.append(kind, profile, preview, signals, activityCell, reviewCell, sessionCell)
    finding.row = tr
  }

  function showReviewState (finding, state, reportId = finding.reportId) {
    finding.state = state
    finding.reportId = Number.isSafeInteger(reportId) && reportId > 0 ? reportId : null
    const cell = finding.reviewCell
    cell.replaceChildren()
    const label = document.createElement('span')
    label.textContent = state === 'approved' ? `Approved for this ${finding.field === 'support' ? 'Support text' : 'description'} `
      : state === 'flagged' ? 'Manually flagged ' : finding.signals.length ? 'Pending review ' : 'Unreviewed prose '
    cell.append(label)

    function actionButton (text, action) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'peertube-button secondary-button'
      button.textContent = text
      button.addEventListener('click', async () => {
        button.disabled = true
        try {
          const result = await postJson(`${reviewRoute}/${action}`, {
            kind: finding.kind.toLowerCase(), id: finding.id, field: finding.field, expectedDigest: finding.digest
          })
          showReviewState(finding, result.status)
          renderRows()
        } catch (error) {
          cell.textContent = `${error.message}. Please scan again.`
        }
      })
      cell.append(button)
    }

    if (state !== 'approved') actionButton(finding.field === 'support' ? 'Approve Support text' : 'Approve description', 'approve')
    if (state === 'flagged') actionButton('Clear manual flag', 'clear')
    else actionButton(finding.field === 'support' ? 'Flag Support text' : 'Flag description', 'flag')

    if (finding.reportId) {
      const reportLink = document.createElement('a')
      reportLink.href = `/admin/moderation/abuses/list?id=${finding.reportId}`
      reportLink.target = '_blank'
      reportLink.rel = 'noopener noreferrer'
      reportLink.className = 'profile-link-review-report-link'
      reportLink.textContent = `Report #${finding.reportId} in moderation queue`
      cell.append(reportLink)
      if (finding.reportTrackingUnavailable) {
        const warning = document.createElement('span')
        warning.textContent = ' Report sent, but tracking is unavailable. Check the queue before sending again.'
        cell.append(warning)
      }
    } else if (!finding.staff && state !== 'approved' && (finding.signals.length > 0 || state === 'flagged')) {
      const reportButton = document.createElement('button')
      reportButton.type = 'button'
      reportButton.className = 'peertube-button secondary-button'
      reportButton.textContent = 'Send to moderation queue'
      reportButton.addEventListener('click', async () => {
        reportButton.disabled = true
        reportButton.textContent = 'Sending report…'
        try {
          const result = await postJson(`${reviewRoute}/report`, {
            kind: finding.kind.toLowerCase(), id: finding.id, field: finding.field, expectedDigest: finding.digest
          })
          if (!Number.isSafeInteger(result.reportId) || result.reportId < 1) throw new Error('Unexpected report response')
          finding.reportTrackingUnavailable = result.trackingUnavailable === true
          showReviewState(finding, state, result.reportId)
        } catch (error) {
          const uncertain = error.outcomeUnknown === true || (error.outcomeUnknown !== false &&
            (!Number.isInteger(error.httpStatus) || error.httpStatus >= 500))
          reportButton.disabled = uncertain
          reportButton.textContent = uncertain ? 'Scan again before retrying' : 'Send to moderation queue'
          const errorLabel = document.createElement('span')
          errorLabel.setAttribute('role', 'alert')
          errorLabel.textContent = uncertain
            ? ' Report outcome unconfirmed. Check the moderation queue, then scan again before retrying.'
            : ` Report request failed: ${error.message}`
          cell.append(errorLabel)
          if (uncertain) {
            const queueLink = document.createElement('a')
            queueLink.href = '/admin/moderation/abuses/list'
            queueLink.target = '_blank'
            queueLink.rel = 'noopener noreferrer'
            queueLink.className = 'profile-link-review-report-link'
            queueLink.textContent = 'Open moderation queue'
            cell.append(document.createTextNode(' '), queueLink)
          }
        }
      })
      cell.append(reportButton)
    }
  }

  async function loadReviewStates (findings) {
    for (const finding of findings) finding.digest = await descriptionDigest(finding.description)
    for (let start = 0; start < findings.length; start += 100) {
      const batch = findings.slice(start, start + 100)
      const result = await postJson(`${reviewRoute}/status`, {
        items: batch.map(finding => ({ kind: finding.kind.toLowerCase(), id: finding.id, field: finding.field, digest: finding.digest }))
      })
      if (!Array.isArray(result.data) || result.data.length !== batch.length) throw new Error('Unexpected review status response')
      batch.forEach((finding, index) => showReviewState(finding, result.data[index].status, result.data[index].reportId))
      renderRows()
    }
  }

  async function loadActivity (findings) {
    const userIds = [ ...new Set(findings.map(finding => finding.userId)) ]
    for (let start = 0; start < userIds.length; start += 100) {
      const batch = userIds.slice(start, start + 100)
      let byUserId
      try {
        const result = await postJson(`${reviewRoute}/activity`, { userIds: batch })
        if (!Array.isArray(result.data)) throw new Error('Unexpected activity response')
        byUserId = new Map(result.data.map(item => [ item.userId, item ]))
      } catch {
        byUserId = new Map()
      }
      for (const finding of findings) {
        if (!batch.includes(finding.userId)) continue
        const activity = byUserId.get(finding.userId)
        finding.activityCell.textContent = ownerActivityLabel(activity)
      }
    }
  }

  async function loadFocusedReview (reference) {
    scanButton.disabled = true
    status.textContent = 'Loading profile from alert…'
    try {
      const { item } = await postJson(`${reviewRoute}/subject`, { kind: reference.kind, id: reference.id, field: reference.field })
      if (item?.kind !== reference.kind || item.id !== reference.id ||
          typeof item.handle !== 'string' || typeof item.description !== 'string' ||
          !Number.isSafeInteger(item.userId)) throw new Error('Unexpected profile response')
      focusMode = true
      options.hidden = true
      findings = []
      tbody.replaceChildren()
      if (!item.description.trim()) {
        renderRows()
        status.textContent = 'This profile no longer has the reviewed text. The alert is no longer current.'
        return
      }
      const finding = {
        kind: item.kind === 'account' ? 'Account' : 'Channel', id: item.id, field: reference.field,
        handle: item.handle, description: item.description, userId: item.userId,
        hosts: profileLinkHosts(item.description), bareHosts: profileBareDomainHosts(item.description),
        signals: profileSignals(item.description), staff: false
      }
      addRow(finding)
      findings.push(finding)
      renderRows()
      await loadReviewStates(findings)
      await loadActivity(findings)
      status.textContent = finding.digest === reference.digest
        ? `Showing the ${reference.field === 'support' ? 'Support text' : 'description'} that triggered this alert.`
        : 'Reviewed text changed since this alert. Review the current text before taking action.'
    } catch (error) {
      focusMode = false
      options.hidden = false
      findings = []
      renderRows()
      status.textContent = `${error.message}. Use Scan local profiles to search again.`
    } finally {
      scanButton.disabled = false
    }
  }

  async function scanPages (path, onRecord, label) {
    let scanned = 0
    progressText.textContent = `Scanning ${label}`
    progress.removeAttribute('value')
    for (let start = 0; !stopRequested; start += 100) {
      const result = await getJson(`${path}${path.includes('?') ? '&' : '?'}start=${start}&count=100&sort=id`)
      if (!Array.isArray(result.data) || !Number.isSafeInteger(result.total)) {
        throw new Error(`Unexpected ${label} response`)
      }
      for (const record of result.data) onRecord(record)
      renderRows()
      scanned += result.data.length
      progress.max = Math.max(result.total, 1)
      progress.value = result.total === 0 ? 1 : Math.min(scanned, result.total)
      status.textContent = `Scanned ${scanned} of ${result.total} ${label}; found ${countNoun(findings.length, 'non-empty text field')}.`
      if (scanned >= result.total || result.data.length === 0) break
    }
    return scanned
  }

  scanButton.addEventListener('click', async () => {
    if (scanning) return
    focusMode = false
    options.hidden = false
    scanning = true
    stopRequested = false
    scanButton.disabled = true
    cancelButton.disabled = false
    includeStaff.disabled = true
    tbody.replaceChildren()
    const usersByAccountId = new Map()
    let localChannelCount = 0
    findings = []
    renderRows()
    status.textContent = 'Scanning users…'
    beginProgress()
    try {
      const userCount = await scanPages('/api/v1/users', user => {
        if (!Number.isSafeInteger(user.id) || !Number.isSafeInteger(user.account?.id)) return
        usersByAccountId.set(user.account.id, { id: user.id, role: roleId(user.role) })
        if (!includeStaff.checked && roleId(user.role) !== 2) return
        const account = user.account
        if (!account || typeof account.name !== 'string') return
        if (typeof account.description === 'string' && account.description.trim()) {
          const hosts = profileLinkHosts(account.description)
          const bareHosts = profileBareDomainHosts(account.description)
          const signals = profileSignals(account.description)
          const finding = {
            kind: 'Account', field: 'description', id: account.id, handle: account.name, hosts, bareHosts, signals,
            userId: user.id, description: account.description, avatars: account.avatars,
            staff: roleId(user.role) !== 2
          }
          addRow(finding)
          findings.push(finding)
        }
      }, 'users')

      if (!stopRequested) {
        status.textContent = `Scanned ${userCount} users. Scanning channels…`
        const channelCount = await scanPages('/api/v1/video-channels', channel => {
          if (channel.isLocal !== true) return
          localChannelCount++
          if (typeof channel.name !== 'string') return
          const owner = usersByAccountId.get(channel.ownerAccount?.id)
          if (!owner) return
          if (!includeStaff.checked && owner.role !== 2) return
          for (const field of [ 'description', 'support' ]) {
            const reviewText = channel[field]
            if (typeof reviewText !== 'string' || !reviewText.trim()) continue
            const hosts = profileLinkHosts(reviewText)
            const bareHosts = profileBareDomainHosts(reviewText)
            const signals = profileSignals(reviewText)
            const finding = {
              kind: 'Channel', field, id: channel.id, handle: channel.name, hosts, bareHosts, signals,
              userId: owner.id, description: reviewText, avatars: channel.avatars,
              staff: owner.role !== 2
            }
            addRow(finding)
            findings.push(finding)
          }
        }, 'channels')
        progressText.textContent = 'Loading review details'
        progress.removeAttribute('value')
        status.textContent = 'Loading review details…'
        await loadReviewStates(findings)
        await loadActivity(findings)
        const remoteChannelCount = channelCount - localChannelCount
        status.textContent = `Scan complete: checked ${countNoun(userCount, 'user')} and ` +
          `${countNoun(localChannelCount, 'local channel')}. Found ${countNoun(findings.length, 'non-empty text field')}. ` +
          `${countNoun(remoteChannelCount, 'remote channel')} excluded from review.`
      } else {
        await loadReviewStates(findings)
        await loadActivity(findings)
        status.textContent = `Scan stopped after finding ${countNoun(findings.length, 'non-empty text field')}.`
      }
    } catch (error) {
      status.textContent = `Scan stopped: ${error.message}. Check your permissions and retry.`
    } finally {
      endProgress()
      scanning = false
      scanButton.disabled = false
      cancelButton.disabled = true
      includeStaff.disabled = false
    }
  })

  cancelButton.addEventListener('click', () => {
    stopRequested = true
    cancelButton.disabled = true
    status.textContent = 'Stopping scan…'
    progressText.textContent = 'Stopping scan'
    progress.removeAttribute('value')
  })

  const alertParams = new URLSearchParams(globalThis.location?.search || '')
  if ([ 'kind', 'id', 'field', 'digest' ].some(name => alertParams.has(name))) {
    const kind = alertParams.get('kind')
    const idText = alertParams.get('id')
    const id = Number(idText)
    const digest = alertParams.get('digest')
    const field = alertParams.get('field') || 'description'
    if ((kind === 'account' || kind === 'channel') && /^[1-9]\d*$/.test(idText || '') &&
        Number.isSafeInteger(id) && /^[a-f0-9]{64}$/.test(digest || '') &&
        (field === 'description' || (kind === 'channel' && field === 'support'))) {
      void loadFocusedReview({ kind, id, field, digest })
    } else {
      status.textContent = 'Invalid alert link. Use Scan local profiles to search again.'
    }
  }
}

export { profileLinkHosts, profileBareDomainHosts, profileSignals, ownerActivityLabel, latestActiveSession, isAlertSettingHidden, register }
// Keep this entry point content-addressed; a CDN may cache a pre-deployment 404.
