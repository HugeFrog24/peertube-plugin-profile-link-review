'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { test } = require('node:test')
const { chromium } = require('playwright')

async function contentBounds (page, png) {
  return page.evaluate(async dataUrl => {
    const image = new Image()
    image.src = dataUrl
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.drawImage(image, 0, 0)
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    let first = canvas.height
    let last = -1
    let left = canvas.width
    let right = -1
    for (let y = 0; y < canvas.height; y++) {
      let content = 0
      for (let x = 0; x < canvas.width; x++) {
        const index = (y * canvas.width + x) * 4
        if (pixels[index] < 245 || pixels[index + 1] < 245 || pixels[index + 2] < 245) {
          content++
          left = Math.min(left, x)
          right = Math.max(right, x)
        }
      }
      if (content >= 2) { first = Math.min(first, y); last = y }
    }
    return { first, last, left, right, width: canvas.width, height: canvas.height }
  }, `data:image/png;base64,${png.toString('base64')}`)
}

test('README screenshots have an outer gutter and no oversized empty tail', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    for (const name of [ 'review-desktop', 'review-mobile', 'review-alert', 'review-email', 'review-telegram' ]) {
      const png = await fs.readFile(path.join(__dirname, '..', 'docs', 'images', `${name}.png`))
      const bounds = await contentBounds(page, png)
      assert.ok(bounds.left >= 16, `${name}: content touches the left edge`)
      assert.ok(bounds.width - bounds.right >= 16, `${name}: content touches the right edge`)
      assert.ok(bounds.first >= 16, `${name}: content touches the top edge`)
      assert.ok(bounds.height - bounds.last <= 120,
        `${name}: ${bounds.height - bounds.last} pixels of blank space below the content`)
    }

    await page.setContent('<style>body{margin:0;background:white;font:16px sans-serif}</style><p>Sample</p>')
    const badCrop = await page.screenshot({ clip: { x: 0, y: 0, width: 800, height: 900 } })
    const bad = await contentBounds(page, badCrop)
    assert.ok(bad.height - bad.last > 120, 'The regression check must reject a large blank tail')
  } finally {
    await browser.close()
  }
})
