'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs/promises')
const path = require('node:path')
const { findHttpHosts, findBareHosts } = require('../lib/links')
const { descriptionSignals } = require('../lib/signals')
const clientScriptPath = require('../package.json').clientScripts[0].script

test('client and server matchers agree on representative descriptions', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const samples = [
    'A bare https://example.org/path?private=secret',
    '[label](HTTP://EXAMPLE.NET/a) and <a href="https://example.org">site</a>',
    'No URL here: www.example.org or ftp://example.org',
    'Visit djchrisrockefeller.com and garden.example.net/path?token=private',
    'Request a quote at sales@example.org',
    'Call +1 211 555 1234 for a quote',
    'Our next event is 2026-12-03',
    'Ordinary profile prose.',
    'abchttps://example.org',
    null
  ]
  for (const sample of samples) {
    assert.deepEqual(client.profileLinkHosts(sample), findHttpHosts(sample))
    assert.deepEqual(client.profileBareDomainHosts(sample), findBareHosts(sample))
    assert.deepEqual(client.profileSignals(sample), descriptionSignals(sample))
  }
})

test('signals distinguish links, email, phone and ordinary prose', () => {
  assert.deepEqual(descriptionSignals('See https://example.org and mail us at info@example.org'), [ 'link', 'email' ])
  assert.deepEqual(descriptionSignals('Visit djchrisrockefeller.com'), [ 'domain' ])
  assert.deepEqual(descriptionSignals('Call +1 211 555 1234'), [ 'phone' ])
  assert.deepEqual(descriptionSignals('Videos about gardening. Updated 2026-12-03.'), [])
})

test('owner activity labels handle singular and missing counts', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', clientScriptPath), 'utf8')
  const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  assert.equal(client.ownerActivityLabel({ videosCount: 0, commentsCount: 0 }), '0 videos · 0 comments')
  assert.equal(client.ownerActivityLabel({ videosCount: 1, commentsCount: 1 }), '1 video · 1 comment')
  assert.equal(client.ownerActivityLabel(), 'Activity unavailable')
})
