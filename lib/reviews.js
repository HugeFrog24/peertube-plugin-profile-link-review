'use strict'

const { createHash } = require('node:crypto')

function validReference (kind, id) {
  return (kind === 'account' || kind === 'channel') && Number.isSafeInteger(id) && id > 0
}

function validField (kind, field = 'description') {
  return field === 'description' || (kind === 'channel' && field === 'support')
}

function subjectKey (prefix, kind, id, field = 'description') {
  if (!validReference(kind, id) || !validField(kind, field)) throw new TypeError('Invalid profile reference')
  return `${prefix}-${kind}${field === 'support' ? '-support' : ''}-${id}`
}

function reviewKey (kind, id, field = 'description') {
  return subjectKey('review-v1', kind, id, field)
}

function reportKey (kind, id, field = 'description') {
  return subjectKey('native-report-v1', kind, id, field)
}

function descriptionDigest (description) {
  return createHash('sha256').update(typeof description === 'string' ? description : '', 'utf8').digest('hex')
}

function isDigest (value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function reviewState (stored, digest) {
  if (stored?.digest !== digest) return 'pending'
  if (stored.status === 'flagged') return 'flagged'
  if (stored.status === 'approved' || stored.approvedAt) return 'approved'
  return 'pending'
}

function reportedAbuseId (stored, digest) {
  return stored?.digest === digest && Number.isSafeInteger(stored.abuseId) && stored.abuseId > 0
    ? stored.abuseId
    : null
}

module.exports = { descriptionDigest, isDigest, reportKey, reportedAbuseId, reviewKey, reviewState, validField, validReference }
