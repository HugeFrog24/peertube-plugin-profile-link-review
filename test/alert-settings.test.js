'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { deliveryEnabled, hasDestination } = require('../lib/alert-settings')

test('only nonempty destination strings opt in an older installation', () => {
  assert.equal(hasDestination(' reviewer@example.org '), true)
  assert.equal(hasDestination('  '), false)
  assert.equal(hasDestination(undefined), false)
  assert.equal(hasDestination(123), false)
})

test('only a saved true or an absent legacy switch enables delivery', () => {
  assert.equal(deliveryEnabled(false), false)
  assert.equal(deliveryEnabled(true), true)
  assert.equal(deliveryEnabled(undefined), true)
  assert.equal(deliveryEnabled(null), false)
})
