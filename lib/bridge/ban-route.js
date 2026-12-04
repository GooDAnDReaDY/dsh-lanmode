import { readLimitedBody } from '../body-limit.js'
import { SELF_LOCK, writeBanFile } from '../bans.js'

export function finishBan(res, limited, list, remote, options) {
  if (!limited.ok) {
    res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Payload Too Large')
    return
  }
  let body
  try {
    body = JSON.parse(limited.text || '{}')
  } catch {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Invalid JSON' }))
    return
  }
  try {
    list.ban(body && body.ip, remote)
  } catch (err) {
    const code = err && err.code
    const status = code === SELF_LOCK || code === 'LOOPBACK' ? 409 : 400
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: code || 'BAN_REJECTED' }))
    return
  }
  const persist = typeof options?.persistBans === 'function'
    ? options.persistBans
    : (options?.state?.banFile && list
      ? () => writeBanFile(options.state.banFile, list, undefined, options.log || options.logger || options.state?.logger)
      : null)

  if (typeof persist === 'function') {
    try {
      const ok = persist(list)
      if (ok === false && list) {
        list.persistenceDegraded = true
      }
    } catch (err) {
      if (list) list.persistenceDegraded = true
      const log = options?.log || options?.logger || options?.state?.logger
      if (log && typeof log.warn === 'function') {
        log.warn(`[dsh-lanmode] Failed to persist bans: ${err?.message || err}`)
      }
    }
  }
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ ok: true }))
}

export function handleBanRoute(req, res, deps) {
  const { options, authManager, isPasswordAuth, remote, role, denyUnlessAdmin } = deps
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', 'allow': 'POST' })
    res.end('Method Not Allowed')
    return true
  }
  const passwordAuthActive = typeof isPasswordAuth === 'function' ? isPasswordAuth() : Boolean(isPasswordAuth)
  if (typeof denyUnlessAdmin === 'function'
    && !denyUnlessAdmin(req, res, authManager, passwordAuthActive, remote, role)) {
    return true
  }
  const list = (options && options.banList) || (options && options.state && options.state.banList)
  if (!list || typeof list.ban !== 'function') {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Ban list unavailable' }))
    return true
  }
  readLimitedBody(req).then((limited) => finishBan(res, limited, list, remote, options))
  return true
}
