'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const manifest = require('../package.json')

const entries = JSON.parse(fs.readFileSync(0, 'utf8'))
assert.equal(entries.length, 1)
assert.equal(entries[0].name, manifest.name)
assert.equal(entries[0].version, manifest.version)

const expected = [
  'LICENSE', 'README.md', 'main.js', 'package.json',
  'lib/alert-settings.js', 'lib/deletion-cleanup.js', 'lib/finding-delivery.js',
  'lib/links.js', 'lib/monitor.js', 'lib/reviews.js', 'lib/signals.js', 'lib/telegram-alerts.js',
  ...manifest.css,
  ...manifest.clientScripts.map(item => item.script)
]
assert.deepEqual(entries[0].files.map(file => file.path).sort(), expected.sort(),
  'The npm package must contain only the approved runtime files')
process.stdout.write(`Verified ${expected.length} npm package files\n`)
