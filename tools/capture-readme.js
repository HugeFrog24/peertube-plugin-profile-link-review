'use strict'

const http = require('node:http')
const path = require('node:path')
const { chromium } = require('playwright')
const { handler } = require('./mock-server')
const { descriptionDigest } = require('../lib/reviews')
const { saveFramedScreenshot } = require('./screenshot-frame')
const { captureTelegram } = require('./capture-telegram')

const outputDirectory = path.join(__dirname, '..', 'docs', 'images')

async function capture (browser, baseUrl, name, viewport, mobile = false, focus = null) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: 'en-US',
    colorScheme: 'light',
    reducedMotion: 'reduce'
  })

  try {
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin !== baseUrl) return route.abort()
      return route.continue()
    })

    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    const url = new URL('/', baseUrl)
    if (focus) {
      for (const [ key, value ] of Object.entries(focus)) url.searchParams.set(key, value)
    }
    await page.goto(url.href, { waitUntil: 'networkidle' })
    if (focus) {
      await page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent ===
        'Showing the description that triggered this alert.')
    } else {
      await page.getByRole('button', { name: 'Scan local profiles' }).click()
      await page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent?.startsWith('Scan complete:'))
    }
    await page.locator('.profile-link-review-table tbody img').evaluateAll(images => Promise.all(images.map(image => {
      if (image.complete) return Promise.resolve()
      return new Promise(resolve => { image.onload = resolve; image.onerror = resolve })
    })))
    if (pageErrors.length) throw new Error(`Mock page failed: ${pageErrors.join('; ')}`)

    // The full phone page is much taller than the review card. Show one real
    // responsive card so the README illustration stays compact.
    const target = mobile
      ? page.locator('.profile-link-review-table tbody tr').first()
      : page.locator('main')
    const screenshot = await target.screenshot({
      animations: 'disabled',
      caret: 'hide',
      scale: 'css'
    })
    await saveFramedScreenshot(page, screenshot, path.join(outputDirectory, name))
  } finally {
    await context.close()
  }
}

async function main () {
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  let browser
  try {
    browser = await chromium.launch({ headless: true })
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    await capture(browser, baseUrl, 'review-desktop.png', { width: 1440, height: 900 })
    await capture(browser, baseUrl, 'review-mobile.png', { width: 390, height: 844 }, true)
    const sampleUsers = await fetch(`${baseUrl}/api/v1/users`, { headers: { Authorization: 'Bearer mock' } })
      .then(response => response.json())
    const sampleAccount = sampleUsers.data.find(user => user.account.name === 'seo_spammer').account
    await capture(browser, baseUrl, 'review-alert.png', { width: 1440, height: 900 }, false, {
      kind: 'account', id: sampleAccount.id, digest: descriptionDigest(sampleAccount.description)
    })
    await captureTelegram(browser, outputDirectory)
    process.stdout.write(`Wrote README screenshots to ${outputDirectory}\n`)
  } finally {
    if (browser) await browser.close()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}

main().catch(error => {
  process.stderr.write(`${error.stack || error}\n`)
  process.exitCode = 1
})
