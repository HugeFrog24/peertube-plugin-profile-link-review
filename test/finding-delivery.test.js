'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createFinding, deliveryRecord } = require('../lib/finding-delivery')

test('a finding omits the original text and keeps delivery state per transport', () => {
  const finding = createFinding('channel', 7, 'support', 'https://example.org/private?token=secret', [ 'link' ])
  assert.deepEqual(Object.keys(finding), [ 'kind', 'id', 'field', 'digest', 'signalTypes' ])
  assert.ok(!JSON.stringify(finding).includes('secret'))

  const fresh = deliveryRecord(null, finding, [ 'email', 'telegram' ])
  assert.deepEqual(fresh.deliveries, { email: 'pending', telegram: 'pending' })
  const partial = deliveryRecord({ digest: finding.digest, deliveries: { email: 'accepted', telegram: 'pending' } },
    finding, [ 'email', 'telegram' ])
  assert.deepEqual(partial.deliveries, { email: 'accepted', telegram: 'pending' })
  assert.equal(deliveryRecord({ digest: finding.digest, deliveries: { email: 'accepted', telegram: 'accepted' } },
    finding, [ 'email', 'telegram' ]), null)
})

test('legacy findings and newly added transports do not replay old alerts', () => {
  const finding = createFinding('account', 8, 'description', 'https://example.org', [ 'link' ])
  assert.equal(deliveryRecord({ digest: finding.digest }, finding, [ 'email', 'telegram' ]), null)
  assert.equal(deliveryRecord({ digest: finding.digest, deliveries: { email: 'skipped' } },
    finding, [ 'email', 'telegram' ]), null)
  assert.deepEqual(deliveryRecord({ digest: finding.digest, deliveries: { email: 'pending' } },
    finding, [ 'email', 'telegram' ]).deliveries, { email: 'pending', telegram: 'skipped' })
})
