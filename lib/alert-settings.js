'use strict'

function hasDestination (value) {
  return typeof value === 'string' && value.trim() !== ''
}

function deliveryEnabled (value) {
  // An absent switch belongs to an older installation where a destination
  // itself opted in to delivery. For saved switches, only true enables sends.
  return value === true || value === undefined
}

module.exports = { deliveryEnabled, hasDestination }
