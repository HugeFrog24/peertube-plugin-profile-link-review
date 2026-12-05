'use strict'

const assert = require('node:assert/strict')
const { chromium } = require('playwright')

async function dismissSetupDialogs (page) {
  const welcome = page.getByRole('button', { name: 'Do not display again' })
  if (await welcome.count()) await welcome.click()
  const warning = page.getByRole('dialog').filter({ hasText: 'Configuration warning!' })
  if (await warning.count()) await warning.locator('input[type="button"][value="Close"]').click()
}

async function checkInstalledPage ({ baseUrl, password, expectedHandle, expectedSupport = false, emailEnabled = false }) {
  const browser = await chromium.launch({ headless: true })
  let context
  try {
    context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light' })
    const page = await context.newPage()
    const login = await page.goto(new URL('/login', baseUrl).href, { waitUntil: 'networkidle' })
    assert.equal(login?.status(), 200, 'Stock PeerTube login page must load')
    await page.locator('#username').fill('root')
    await page.locator('#password').fill(password)
    await Promise.all([
      page.waitForURL(url => !url.pathname.startsWith('/login')),
      page.locator('input[type="submit"]').click()
    ])
    await page.waitForFunction(() => localStorage.getItem('access_token') && localStorage.getItem('role') !== null)
    await dismissSetupDialogs(page)

    await page.goto(new URL('/admin/settings/plugins/show/peertube-plugin-profile-link-review', baseUrl).href,
      { waitUntil: 'networkidle' })
    await dismissSetupDialogs(page)
    const emailSwitch = page.locator('#review-email-enabled-wrapper input[type="checkbox"]')
    const telegramSwitch = page.locator('#review-telegram-enabled-wrapper input[type="checkbox"]')
    await emailSwitch.waitFor()
    assert.equal(await emailSwitch.isChecked(), emailEnabled)
    assert.equal(await telegramSwitch.isChecked(), false)
    assert.equal(await page.locator('#review-alert-email-wrapper my-dynamic-form-field').isVisible(), emailEnabled)
    for (const name of [ 'review-telegram-bot-token', 'review-telegram-chat-id' ]) {
      assert.equal(await page.locator(`#${name}-wrapper my-dynamic-form-field`).isVisible(), false)
    }
    if (!emailEnabled) await page.locator('#review-email-enabled-wrapper my-peertube-checkbox label').click()
    assert.equal(await emailSwitch.isChecked(), true, 'Email checkbox changes when its native PeerTube label is clicked')
    await page.locator('#review-alert-email-wrapper my-dynamic-form-field').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#review-telegram-bot-token-wrapper my-dynamic-form-field').isVisible(), false)
    await page.locator('#review-telegram-enabled-wrapper my-peertube-checkbox label').click()
    assert.equal(await telegramSwitch.isChecked(), true, 'Telegram checkbox changes when its native PeerTube label is clicked')
    await page.locator('#review-telegram-bot-token-wrapper my-dynamic-form-field').waitFor({ state: 'visible' })
    await page.locator('#review-telegram-chat-id-wrapper my-dynamic-form-field').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#review-sweep-minutes-wrapper my-dynamic-form-field').isVisible(), true)

    await page.goto(new URL('/my-account/p/profile-link-review', baseUrl).href, { waitUntil: 'networkidle' })
    await dismissSetupDialogs(page)
    const review = page.locator('.profile-link-review')
    const scan = review.getByRole('button', { name: 'Scan local profiles' })
    await scan.waitFor()
    await scan.click()
    await page.waitForFunction(() =>
      document.querySelector('.profile-link-review [role="status"]')?.textContent?.startsWith('Scan complete:'))
    const row = review.locator('tbody tr').filter({ hasText: expectedHandle }).first()
    await row.waitFor()
    assert.match(await row.innerText(), /example\.invalid/)
    assert.equal(await review.locator('input[type="checkbox"]').count(), 3)
    if (expectedSupport) {
      const supportRow = review.locator('tbody tr').filter({ hasText: expectedHandle }).filter({ hasText: 'Channel Support' })
      await supportRow.waitFor()
      assert.match(await supportRow.innerText(), /fund\.example\.invalid/)
      assert.equal(await supportRow.getByRole('button', { name: 'Approve Support text' }).count(), 1)
      assert.ok(!(await supportRow.innerText()).includes('synthetic-secret'))
    }

    const sessionStarts = []
    await page.route(/\/api\/v1\/users\/\d+\/token-sessions\?/, async route => {
      const start = Number(new URL(route.request().url()).searchParams.get('start'))
      sessionStarts.push(start)
      await route.fulfill({ json: {
        total: 205,
        data: Array.from({ length: 100 }, (_, index) => ({
          loginIP: '192.0.2.10', lastActivityIP: start === 100 && index === 99 ? '192.0.2.21' : '192.0.2.11',
          loginDate: '2026-01-01T00:00:00Z', lastActivityDate: start === 100 && index === 99
            ? '2026-01-04T00:00:00Z' : '2026-01-02T00:00:00Z'
        }))
      } })
    })
    await row.getByRole('button', { name: 'Check session IP' }).click()
    await row.getByText('Checked 200 newest active sessions of 205.', { exact: false }).waitFor()
    assert.deepEqual(sessionStarts, [ 0, 100 ])
    assert.match(await row.innerText(), /192\.0\.2\.21/)

    for (const width of [ 390, 1440 ]) {
      for (const colorScheme of [ 'light', 'dark' ]) {
        await page.setViewportSize({ width, height: 844 })
        await page.emulateMedia({ colorScheme })
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
        const layout = await review.evaluate(element => {
          const bounds = element.getBoundingClientRect()
          const buttons = [ ...element.querySelectorAll('button') ].filter(button =>
            button.getClientRects().length && !button.disabled)
          const scanButton = element.querySelector('.profile-link-review-controls button')
          return {
            width: element.clientWidth,
            scrollWidth: element.scrollWidth,
            left: bounds.left,
            right: bounds.right,
            viewportWidth: innerWidth,
            buttonBackground: getComputedStyle(scanButton).backgroundColor,
            overflowingButtons: buttons.filter(button => {
              const rect = button.getBoundingClientRect()
              return rect.left < -1 || rect.right > innerWidth + 1
            }).map(button => button.textContent.trim())
          }
        })
        assert.ok(layout.width > 0 && layout.scrollWidth <= layout.width + 1,
          `${width}px ${colorScheme} plugin overflow: ${JSON.stringify(layout)}`)
        assert.ok(layout.left >= -1 && layout.right <= layout.viewportWidth + 1,
          `${width}px ${colorScheme} page outside viewport: ${JSON.stringify(layout)}`)
        assert.deepEqual(layout.overflowingButtons, [],
          `${width}px ${colorScheme} buttons outside viewport`)
        assert.notEqual(layout.buttonBackground, 'rgba(0, 0, 0, 0)',
          `${width}px ${colorScheme} scan button lost the PeerTube theme`)
      }
    }
  } finally {
    if (context) await context.close()
    await browser.close()
  }
}

module.exports = { checkInstalledPage }
