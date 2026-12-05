'use strict'

const { findHttpHosts, findBareHosts } = require('./links')

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i
const PHONE_PATTERN = /(?:\+\d[\d(). \t-]{5,40}\d|\b(?:call|phone|tel|sms|whatsapp|text)\s*:?\s*\+?\d[\d(). \t-]{5,40}\d)/gi

function descriptionSignals (value) {
  if (typeof value !== 'string') return []

  const signals = []
  if (findHttpHosts(value).length) signals.push('link')
  if (findBareHosts(value).length) signals.push('domain')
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

module.exports = { descriptionSignals }
