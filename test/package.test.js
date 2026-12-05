'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const manifest = require('../package.json')

test('npm package name follows PeerTube plugin naming convention', () => {
  assert.match(
    manifest.name,
    /^peertube-plugin-[a-z]+(?:-[a-z]+)*$/,
    'PeerTube only indexes plugins named peertube-plugin-... with lowercase letters and hyphens'
  )
})

test('client asset URLs contain their content hash for PeerTube cache safety', () => {
  const assets = [ ...manifest.css, ...manifest.clientScripts.map(item => item.script) ]
  for (const asset of assets) {
    const match = /^client\/[a-z-]+-([a-f0-9]{12})\.(?:css|js)$/.exec(asset)
    assert.ok(match, `${asset} needs a 12-character SHA-256 suffix`)
    const content = fs.readFileSync(path.join(__dirname, '..', asset))
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 12)
    assert.equal(match[1], hash, `${asset} changed; rename it and update package.json`)
  }
})
