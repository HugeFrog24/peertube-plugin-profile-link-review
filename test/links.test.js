'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { findHttpHosts, findBareHosts, bareDomainReferences } = require('../lib/links')

test('finds plain, Markdown and HTML links without retaining URL secrets', () => {
  assert.deepEqual(
    findHttpHosts('See https://EXAMPLE.org/path?token=secret and [site](http://other.test/a). <a href="https://example.org">x</a>'),
    [ 'example.org', 'other.test' ]
  )
})

test('ignores non-links and malformed HTTP text', () => {
  assert.deepEqual(findHttpHosts('www.example.org ftp://example.org http:// https://'), [])
  assert.deepEqual(findHttpHosts(null), [])
})

test('does not treat a scheme inside another word as a link', () => {
  assert.deepEqual(findHttpHosts('abchttps://example.org'), [])
})

test('finds bare domains without confusing URLs, email addresses or other schemes', () => {
  assert.deepEqual(findBareHosts('DJ at djchrisrockefeller.com and WWW.Example.org. ' +
    'Mail info@example.net; visit https://linked.example.com/a or ftp://files.example.org/x.'),
  [ 'djchrisrockefeller.com', 'www.example.org' ])
  assert.deepEqual(findBareHosts('Ordinary prose and a version 2.4.'), [])
  assert.deepEqual(findBareHosts(null), [])
})

test('bare-domain references include paths so previews can redact query strings', () => {
  const text = 'See garden.example.com/offer?token=private and shop.example.org.'
  assert.deepEqual(bareDomainReferences(text), [
    { host: 'garden.example.com', start: 4, end: 42 },
    { host: 'shop.example.org', start: 47, end: 63 }
  ])
})
