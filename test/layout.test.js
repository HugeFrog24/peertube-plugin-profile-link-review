'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { test } = require('node:test')
const { chromium, firefox } = require('playwright')
const { handler } = require('../tools/mock-server')

test('review controls remain usable at phone and desktop widths in light and dark themes', async () => {
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  let browser
  try {
    const url = `http://127.0.0.1:${server.address().port}/`
    for (const browserType of [ chromium, firefox ]) {
      browser = await browserType.launch({ headless: true })
      for (const width of [ 390, 1440 ]) {
        for (const colorScheme of [ 'light', 'dark' ]) {
          const context = await browser.newContext({ viewport: { width, height: 844 }, colorScheme })
          try {
            const page = await context.newPage()
            const errors = []
            page.on('pageerror', error => errors.push(error.message))
            await page.goto(url, { waitUntil: 'networkidle' })
            await page.getByRole('button', { name: 'Scan local profiles' }).click()
            await page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent?.startsWith('Scan complete:'))
            assert.deepEqual(errors, [], `${browserType.name} ${width}px ${colorScheme} page errors`)
            const metrics = await page.evaluate(() => {
              const buttons = [ ...document.querySelectorAll('#app button') ].filter(button =>
                button.getClientRects().length && !button.disabled)
              return {
                documentWidth: document.documentElement.scrollWidth,
                viewportWidth: document.documentElement.clientWidth,
                overflowingButtons: buttons.filter(button => {
                  const bounds = button.getBoundingClientRect()
                  return bounds.left < 0 || bounds.right > innerWidth + 1
                }).map(button => button.textContent.trim()),
                background: getComputedStyle(document.body).backgroundColor,
                cardCount: document.querySelectorAll('.profile-link-review-table tbody tr').length
              }
            })
            assert.ok(metrics.documentWidth <= metrics.viewportWidth + 1,
              `${browserType.name} ${width}px ${colorScheme} horizontal overflow: ${JSON.stringify(metrics)}`)
            assert.deepEqual(metrics.overflowingButtons, [], `${browserType.name} ${width}px ${colorScheme} buttons outside viewport`)
            assert.ok(metrics.cardCount >= 1)
            assert.equal(metrics.background, colorScheme === 'dark' ? 'rgb(24, 20, 18)' : 'rgb(255, 255, 255)')
            const supportRow = page.locator('.profile-link-review-table tbody tr').filter({ hasText: 'Channel Support' })
            assert.equal(await supportRow.count(), 1)
            assert.match(await supportRow.innerText(), /garden\.example\.com/)
            assert.equal(await supportRow.getByRole('button', { name: 'Approve Support text' }).count(), 1)
            assert.ok(!(await supportRow.innerText()).includes('token=private'))
            if (width === 390 && colorScheme === 'light') {
              await page.route('**/review/report', route => route.fulfill({
                status: 502,
                contentType: 'application/json',
                body: JSON.stringify({ outcomeUnknown: true, error: 'PeerTube did not confirm the report.' })
              }))
              await page.getByRole('button', { name: 'Send to moderation queue' }).first().click()
              const retry = page.getByRole('button', { name: 'Scan again before retrying' }).first()
              await retry.waitFor()
              assert.equal(await retry.isDisabled(), true)
              assert.match(await page.getByRole('alert').first().textContent(), /Check the moderation queue/)
              assert.equal(await page.getByRole('link', { name: 'Open moderation queue' }).first().isVisible(), true)
              assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
            }
          } finally {
            await context.close()
          }
        }
      }
      await browser.close()
      browser = undefined
    }
  } finally {
    if (browser) await browser.close()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
