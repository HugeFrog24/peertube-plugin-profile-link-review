'use strict'

const { descriptionDigest } = require('./reviews')

function createFinding (kind, id, field, description, signalTypes) {
  return Object.freeze({
    kind, id, field, digest: descriptionDigest(description), signalTypes: Object.freeze([ ...signalTypes ])
  })
}

function deliveryRecord (previous, finding, transportNames) {
  if (previous?.digest === finding.digest) {
    // A marker from before delivery states means this text was already handled.
    if (!previous.deliveries || typeof previous.deliveries !== 'object') return null
    const deliveries = {}
    for (const name of transportNames) {
      // Adding a transport never sends alerts for findings observed earlier.
      deliveries[name] = Object.hasOwn(previous.deliveries, name)
        ? previous.deliveries[name] : 'skipped'
    }
    if (!Object.values(deliveries).includes('pending')) return null
    return { digest: finding.digest, deliveries }
  }

  return {
    digest: finding.digest,
    deliveries: Object.fromEntries(transportNames.map(name => [ name, 'pending' ]))
  }
}

module.exports = { createFinding, deliveryRecord }
