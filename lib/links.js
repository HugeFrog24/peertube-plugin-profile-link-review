'use strict'

// Keep explicit links separate from bare domains: only links are eligible for automatic HTML enforcement.
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`\\]+/gi
const SCHEME_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`\\]+/gi
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const BARE_DOMAIN_PATTERN = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,59}|[a-z]{2,63}))(?![a-z0-9_-])(?::\d{1,5})?(?:[/?#][^\s<>"'`\\]*)?/gi

function bareDomainReferences (value) {
  if (typeof value !== 'string') return []

  // Preserve indexes so the client can redact the exact domain reference in its preview.
  const masked = value
    .replace(SCHEME_URL_PATTERN, match => ' '.repeat(match.length))
    .replace(EMAIL_PATTERN, match => ' '.repeat(match.length))
  const references = []
  for (const match of masked.matchAll(BARE_DOMAIN_PATTERN)) {
    if (match[1].length > 253) continue
    const text = match[0].replace(/[),.;!?\]}]+$/g, '')
    references.push({ host: match[1].toLowerCase(), start: match.index, end: match.index + text.length })
  }
  return references
}

function findBareHosts (value) {
  return [...new Set(bareDomainReferences(value).map(reference => reference.host))].sort()
}

function findHttpHosts (value) {
  if (typeof value !== 'string') return []

  const hosts = new Set()
  for (const match of value.matchAll(URL_PATTERN)) {
    const candidate = match[0].replace(/[),.;!?\]}]+$/g, '')
    try {
      const url = new URL(candidate)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
        hosts.add(url.hostname.toLowerCase())
      }
    } catch {
      // Incomplete URL-like text is not a backlink.
    }
  }

  return [...hosts].sort()
}

module.exports = { findHttpHosts, findBareHosts, bareDomainReferences }
