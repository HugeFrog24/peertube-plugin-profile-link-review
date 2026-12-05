'use strict'

const path = require('node:path')
const { findingMessage } = require('../lib/telegram-alerts')
const { saveFramedScreenshot } = require('./screenshot-frame')

const sampleFinding = Object.freeze({
  kind: 'channel', id: 8, field: 'support', signalTypes: [ 'link', 'email' ]
})

function escapeHtml (value) {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character])
}

async function captureTelegram (browser, outputDirectory) {
  const context = await browser.newContext({
    viewport: { width: 440, height: 420 }, deviceScaleFactor: 1,
    locale: 'en-US', colorScheme: 'light', reducedMotion: 'reduce'
  })
  try {
    const page = await context.newPage()
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>
      * { box-sizing: border-box }
      body { margin: 0; background: #fff; font-family: Arial, sans-serif }
      .chat-preview { width: 390px; overflow: hidden; border-radius: 16px; background: #e4eee8; color: #23323b }
      .chat-header { height: 58px; display: flex; align-items: center; gap: 10px; padding: 0 15px; background: #fff;
        border-bottom: 1px solid #dce5e8 }
      .back { color: #268bc4; font-size: 30px; line-height: 1; margin-right: 1px }
      .avatar { width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center;
        color: #fff; background: #d98739; font-size: 18px; font-weight: bold }
      .bot-name { font-size: 15px; font-weight: bold; line-height: 1.15 }
      .bot-type { margin-top: 2px; color: #798d99; font-size: 12px }
      .chat-feed { min-height: 235px; padding: 16px 14px 20px; background: #e4eee8 }
      .date { width: max-content; margin: 0 auto 15px; padding: 4px 9px; border-radius: 9px;
        color: #fff; background: #8ca99a; font-size: 11px }
      .message { width: 328px; max-width: 100%; padding: 11px 12px 7px; border-radius: 4px 13px 13px 13px;
        background: #fff; box-shadow: 0 1px 3px #56706333 }
      .message-text { font-size: 14px; line-height: 1.43 }
      .time { margin-top: 3px; text-align: right; color: #899da7; font-size: 11px }
      .action { width: 328px; max-width: 100%; margin-top: 5px; padding: 9px 10px;
        border-radius: 8px; background: #f9fcff; color: #2389be; text-align: center;
        font-size: 13px; font-weight: bold; box-shadow: 0 1px 3px #56706322 }
    </style>
    <div class="chat-preview" role="img" aria-label="Illustration of a Telegram bot alert with synthetic finding data">
      <div class="chat-header"><span class="back" aria-hidden="true">‹</span>
        <span class="avatar" aria-hidden="true">P</span><div><div class="bot-name">Profile Link Review</div>
        <div class="bot-type">bot</div></div></div>
      <div class="chat-feed"><div class="date">Today</div>
        <div class="message"><div class="message-text">${escapeHtml(findingMessage(sampleFinding))}</div>
          <div class="time">14:42</div></div>
        <div class="action">Review in PeerTube</div>
      </div>
    </div>`)
    const screenshot = await page.locator('.chat-preview').screenshot({ animations: 'disabled', scale: 'css' })
    await saveFramedScreenshot(page, screenshot, path.join(outputDirectory, 'review-telegram.png'))
  } finally {
    await context.close()
  }
}

module.exports = { captureTelegram }
