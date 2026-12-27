import { noteSuppressed } from './best-effort.js'
import net from 'node:net'

function knock(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (answer) => {
      socket.removeAllListeners()
      try { socket.destroy() } catch (err) { noteSuppressed('mode.socket-destroy', err) }
      resolve(answer)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.on('connect', () => done(true))
    socket.on('error', () => done(false))
  })
}

export function isLoopback(address) {
  const clean = String(address).trim()
  return clean === 'localhost' || clean === '::1' || clean === '[::1]' || /^127\./.test(clean)
}

export function worthAsking(address) {
  const clean = String(address ?? '').trim()
  if (!clean || isLoopback(clean)) return false
  if (/^fe80:/i.test(clean)) return false
  if (/^169\.254\./.test(clean)) return false
  return /^[0-9.]+$/.test(clean) || clean.includes(':')
}

export async function detectMode(options) {
  const probe = options.probe ?? knock
  const timeoutMs = options.timeoutMs ?? 1000
  const addresses = (options.addresses ?? []).filter(worthAsking)

  if (!options.port) {
    return { mode: 'proxy', reason: 'Harness port is unknown — staying in proxy mode' }
  }
  if (addresses.length === 0) {
    return { mode: 'proxy', reason: 'No network addresses found — staying in proxy mode' }
  }

  let answers
  try {
    answers = await Promise.all(addresses.map((address) => probe(address, options.port, timeoutMs)))
  } catch (failed) {
    return {
      mode: 'proxy',
      reason: 'Probing failed (' + String(failed.message || failed) + ') — staying in proxy mode',
    }
  }

  const busy = addresses.filter((address, index) => answers[index])
  if (busy.length) {
    return {
      mode: 'proxy',
      reason: 'Address ' + busy[0] + ':' + options.port + ' is already responding — network is served by existing proxy',
    }
  }

  if (options.directPort) {
    let taken = false
    try {
      taken = await probe('127.0.0.1', options.directPort, timeoutMs)
    } catch (_) {
      taken = false
    }
    if (taken) {
      return {
        mode: 'proxy',
        reason: 'Port ' + options.directPort + ' is already in use — listener not started',
      }
    }
  }

  return {
    mode: 'direct',
    reason: 'No listener on ' + addresses.length + ' network addresses on port ' + options.port
      + ' — starting direct listener',
  }
}
