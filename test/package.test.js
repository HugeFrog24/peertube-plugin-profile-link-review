'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const manifest = require('../package.json')
const lock = require('../package-lock.json')

test('package and lockfile agree on the release version', () => {
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(lock.packages[''].name, manifest.name)
})

test('npm package name follows PeerTube plugin naming convention', () => {
  assert.match(
    manifest.name,
    /^peertube-plugin-[a-z]+(?:-[a-z]+)*$/,
    'PeerTube only indexes plugins named peertube-plugin-... with lowercase letters and hyphens'
  )
})

test('README images resolve to repository files excluded from npm', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8')
  const imageUrls = [ ...readme.matchAll(/<img\s+src="([^"]+)"/g) ].map(match => match[1])
  assert.ok(imageUrls.length > 0, 'README should illustrate the plugin')
  const prefix = `https://raw.githubusercontent.com/HugeFrog24/${manifest.name}/main/`
  for (const url of imageUrls) {
    assert.ok(url.startsWith(`${prefix}docs/images/`), `${url} must point to a public repository image`)
    const imagePath = url.slice(prefix.length)
    assert.ok(fs.statSync(path.join(__dirname, '..', imagePath)).size > 1000,
      `${imagePath} must exist and contain an image`)
  }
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
