'use strict'

const fs = require('node:fs/promises')

const SCREENSHOT_GUTTER_PX = 24

async function saveFramedScreenshot (page, screenshot, outputPath) {
  const frame = await page.context().newPage()
  try {
    const dataUrl = `data:image/png;base64,${screenshot.toString('base64')}`
    await frame.setContent(`<!doctype html><meta charset="utf-8"><style>
      body { margin: 0; background: #fff }
      #frame { display: inline-block; padding: ${SCREENSHOT_GUTTER_PX}px; background: #fff }
      img { display: block }
    </style><div id="frame"><img alt="" src="${dataUrl}"></div>`)
    await frame.locator('img').evaluate(image => image.decode())
    const result = await frame.locator('#frame').screenshot({ animations: 'disabled', scale: 'css' })
    const width = screenshot.readUInt32BE(16)
    const height = screenshot.readUInt32BE(20)
    if (result.readUInt32BE(16) !== width + 2 * SCREENSHOT_GUTTER_PX ||
        result.readUInt32BE(20) !== height + 2 * SCREENSHOT_GUTTER_PX) {
      throw new Error('Screenshot outer gutter was clipped')
    }
    await fs.writeFile(outputPath, result)
  } finally {
    await frame.close()
  }
}

module.exports = { saveFramedScreenshot, SCREENSHOT_GUTTER_PX }
