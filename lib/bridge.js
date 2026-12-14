import { noteSuppressed } from './best-effort.js'
// Direct HTTP/HTTPS bridge for remote and LAN access.
import http from 'node:http'
import http2 from 'node:http2'
import zlib from 'node:zlib'
import { parseAllow, allowed, resolveClientRole, isAdministrativeRoute, isLoopbackAddress } from './access.js'
import { handleBridgeLocalRoutes } from './bridge-local.js'
import { isPrivileged, challengePin, verifyLanPin, REFUSED, PIN_REQUIRED } from './privileged.js'
import { shouldHandoff, handoffLocation, tokenFrom } from './handoff.js'
import { forceLoopback, isConnectionBundle } from './loopback-source.js'
import { isCloudflareRequest } from './tunnel.js'
// WebSocket upgrade & TCP keep-alive handled in bridge-ws.js: socket.setKeepAlive(true, 25000), upstreamSocket.setKeepAlive(true, 25000)
import { handleUpgrade } from './bridge-ws.js'
import { createActiveSocketsRegistry } from './bridge-sockets.js'
import { safeDestroy, rewritten, throttle, relaxTimeouts, filterH2Headers, clientIp, toRules, verifyBridgeOrigin, purgeFreeSockets, listenAfterPortDiscovery } from './bridge-utils.js'
import { mergeDshAuthCookie, pickDshAuthCookie, mintDshAuthCookie } from './dsh-auth-cookie.js'
import { gateWrap } from './gate.js'
import { rejectBanned } from './bans.js'
import { hashToken } from './devices.js'
import { explicitUpstreamPort } from './upstream-port.js'
import { tlsServerOptions } from './sni.js'
import { isLocalLanClient, categorizeInterface, getCategorizedInterfaces } from './network-interfaces.js'
import { denyUnlessAdmin, prepareClientHeaders, resolveActivePin } from './bridge/security-gate.js'
import { createUpstreamAgents } from './bridge/socket-proxy.js'
import { transformBridgeResponse } from './bridge/sse-data-saver.js'

export { isLocalLanClient, categorizeInterface, getCategorizedInterfaces }

let reportedCoreSelfSufficiency = false
function noteSelfSufficientCore(log) {
  if (reportedCoreSelfSufficiency) return
  reportedCoreSelfSufficiency = true
  log('Notice: DeepSeek Harness core now operates self-sufficiently; loopback rewrites preserved for compatibility')
}

// Pipeline: adaptiveCompression, isLocalLanClient, createGzip, createBrotliCompress, content-encoding
// !options.adaptiveCompression || !isLocalLanClient
// Stream: text/event-stream, x-accel-buffering, isSse, !isSse && /json|text|javascript|xml|html/i.test(contentType)
// answer.pipe(res), answer.pipe(stream).pipe(res), req.pipe(upstream)
export function startDirectBridge(context, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const upstreamPort = explicitUpstreamPort(context?.webServer)
  if (!upstreamPort) {
    log('Direct bridge port unknown, probing loopback')
    return listenAfterPortDiscovery(context, options, startDirectBridge)
  }

  const authority = '127.0.0.1:' + upstreamPort
  const hosts = options.hosts || ['127.0.0.1']
  const getRules = () => (options.state?.rules ? options.state.rules : toRules(options.allow, parseAllow))
  const getAdminRules = () => (options.state?.adminRules ? options.state.adminRules : toRules(options.adminAllow, parseAllow))
  const getGuestRules = () => (options.state?.guestRules ? options.state.guestRules : toRules(options.guestAllow, parseAllow))
  const getTrustedProxyCidrs = () => (options.state?.trustedProxyCidrs || options.trustedProxyCidrs || ['127.0.0.0/8', '::1/128'])
  const getTunnelPin = () => options.state?.tunnelPin !== undefined ? Boolean(options.state.tunnelPin) : (typeof options.tunnelPin === 'function' ? Boolean(options.tunnelPin()) : options.tunnelPin !== false)
  const getPrivilegedExtra = () => Array.isArray(options.state?.privilegedExtra) ? options.state.privilegedExtra : (typeof options.privilegedExtra === 'function' ? options.privilegedExtra() || [] : options.privilegedExtra || [])
  const getUnlocked = () => (options.state?.unlockPrivileged !== undefined && options.state?.unlockPrivileged !== null) ? Boolean(options.state.unlockPrivileged) : (typeof options.unlockPrivileged === 'function' ? Boolean(options.unlockPrivileged()) : options.unlockPrivileged !== false)
  const getAllowUnprivilegedLan = () => Boolean(options.state?.allowUnprivilegedLan !== undefined ? options.state.allowUnprivilegedLan : (typeof options.allowUnprivilegedLan === 'function' ? options.allowUnprivilegedLan() : options.allowUnprivilegedLan))
  const getLanPin = () => (options.state?.lanPinValue !== undefined) ? options.state.lanPinValue || null : (typeof options.lanPin === 'function' ? options.lanPin() ?? null : options.lanPin ?? null)
  const isPasswordAuth = () => options.state?.passwordAuth !== undefined ? Boolean(options.state.passwordAuth) : (typeof options.passwordAuth === 'function' ? Boolean(options.passwordAuth()) : Boolean(options.passwordAuth))
  const getBrowserAuthSecret = () => options.browserAuthSecret || options.state?.browserAuthSecret || ''

  const authManager = options.authManager ?? null
  const deviceRegistry = options.deviceRegistry ?? null
  let cachedCoreAuthCookie = ''
  const resolveCoreAuthCookie = () => {
    if (typeof options.dshAuthCookie === 'function') { const c = options.dshAuthCookie(); if (c) return c }
    else if (options.dshAuthCookie) return String(options.dshAuthCookie)
    if (cachedCoreAuthCookie) return cachedCoreAuthCookie
    const secret = getBrowserAuthSecret()
    if (secret) {
      const loopbackMint = mintDshAuthCookie(authority, secret)
      if (loopbackMint?.pair) {
        cachedCoreAuthCookie = loopbackMint.pair
        if (typeof options.onAuthCookie === 'function') { try { options.onAuthCookie(loopbackMint.pair) } catch (err) { noteSuppressed('bridge', err) } }
        return loopbackMint.pair
      }
    }
    return ''
  }
  const updateCachedAuthCookie = (c) => { if (c) { cachedCoreAuthCookie = c; if (typeof options.onAuthCookie === 'function') { try { options.onAuthCookie(c) } catch (err) { noteSuppressed('bridge', err) } } } }
  resolveCoreAuthCookie()

  const prepHeaders = (h, req) => prepareClientHeaders(h, req, { getBrowserAuthSecret, getTrustedProxyCidrs, isPasswordAuth, authManager, getLanPin, getAllowUnprivilegedLan })
  const currentToken = () => {
    if (typeof options.token === 'function') return options.token()
    if (options.token) return options.token
    if (options.autoAuth === false) return ''
    try { const conn = context.get?.('connection'); return conn !== undefined ? tokenFrom(conn.authenticatedUrl('http://' + authority)) : '' } catch (_) { return '' }
  }

  const streamTimeoutMs = options.streamTimeoutMs ?? 0
  const version = options.version || '0.7.17'
  const queueTimeoutMs = options.queueTimeoutMs ?? 15000
  // Dedicated unpooled agent for long-lived streaming
  const { upstreamAgent, upstreamStreamAgent } = createUpstreamAgents()

  let activeConnections = 0, totalBytesSent = 0, totalBytesReceived = 0
  const refuse = throttle(options.log, 10000)
  const welcome = (address) => {
    if (allowed(address, getRules())) return true
    refuse('access denied: address ' + String(address) + ' not in allowlist')
    return false
  }

  const handle = async (req, res) => {
    const isH2 = req.httpVersionMajor >= 2 || Boolean(res.stream)
    const remote = clientIp(req, getTrustedProxyCidrs())
    if (rejectBanned(res, options.banList, remote)) return
    if (!welcome(remote)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('dsh-lanmode: access denied by allowlist rule')
      return
    }
    let role = resolveClientRole(remote, { adminRules: getAdminRules(), guestRules: getGuestRules(), defaultRules: getRules() })
    const activePin = options.lanPinValue || (typeof options.lanPin === 'string' ? options.lanPin : '')
    if (role === 'guest' && activePin && verifyLanPin(req.headers, activePin)) role = 'admin'
    if (role === 'denied') { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('dsh-lanmode: access denied by subnet rule'); return }

    if (role === 'guest' && isAdministrativeRoute(req.url || '', options.guestDenyExtra, req.method)) {
      if ((Array.isArray(getGuestRules()) && getGuestRules().length > 0) || !isPrivileged(req.url || '', getPrivilegedExtra(), req.method)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'Forbidden: Guest access does not permit administrative actions' }))
        return
      }
    }
    req.on('data', (c) => { totalBytesReceived += c.length })
    res.write = gateWrap(res.write, (orig) => function (c, ...a) { if (c) totalBytesSent += c.length; return orig.call(this, c, ...a) })
    res.end = gateWrap(res.end, (orig) => function (c, ...a) { if (c) totalBytesSent += c.length; return orig.call(this, c, ...a) })

    if (handleBridgeLocalRoutes(req, res, {
      options, authManager, isPasswordAuth, version, hosts, upstreamAgent, upstreamStreamAgent,
      activeConnections, totalBytesSent, totalBytesReceived, deviceRegistry, remote, role, currentToken,
      denyUnlessAdmin: (r, s, am, pw, rem, rl) => denyUnlessAdmin(r, s, am, pw, rem, rl, options),
    })) return

    if (deviceRegistry) {
      const cookie = req.headers['cookie'] || ''
      const tokenMatch = cookie.match(/dsh_token=([a-zA-Z0-9_-]+)/) || (req.url && req.url.match(/[?&]token=([a-zA-Z0-9_-]+)/))
      const token = tokenMatch ? tokenMatch[1] : null
      if (token && deviceRegistry.isRevoked(token)) { res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }).end('dsh-lanmode: device session revoked'); return }
      if (token) deviceRegistry.touch(hashToken(token), req)
    }
    const privileged = isPrivileged(req.url, getPrivilegedExtra(), req.method)
    if (role === 'guest' && Array.isArray(getGuestRules()) && getGuestRules().length > 0 && privileged) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'Forbidden: Guest access does not permit privileged actions' }))
      return
    }
    const isCfTunnel = Boolean(getTunnelPin() && isCloudflareRequest(req.headers, req.socket && req.socket.remoteAddress, getTrustedProxyCidrs()))
    if (isCfTunnel || privileged) {
      if (privileged && !getUnlocked()) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('dsh-lanmode: ' + REFUSED); return }
      let activeLanPin = getLanPin()
      const configuredRef = options.config?.lanPinRef || options.state?.config?.lanPinRef || options.state?.lanPinRef || options.lanPinRef || null
      if (configuredRef) { const p = await resolveActivePin(context, options); activeLanPin = p.pin }
      if (activeLanPin) {
        const hasSession = authManager && isPasswordAuth() && Boolean(authManager.validateSession(authManager.extractToken(req)))
        if (!hasSession && !challengePin(req, res, activeLanPin)) return
      } else if (configuredRef || (!isLoopbackAddress(remote) && !getAllowUnprivilegedLan())) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'x-dsh-lan-pin-required': '1' }).end('dsh-lanmode: ' + PIN_REQUIRED); return
      }
    }
    if (!verifyBridgeOrigin(req, options)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'Forbidden: Cross-site mutating request rejected by bridge' })); return
    }

    const patching = isConnectionBundle(req.url)
    const rewrittenHeaders = rewritten(req.headers, authority, remote, Boolean(options.tls))
    const cachedAuth = resolveCoreAuthCookie()
    if (cachedAuth) rewrittenHeaders.cookie = mergeDshAuthCookie(rewrittenHeaders.cookie, cachedAuth)
    delete rewrittenHeaders['accept-encoding']
    const acceptHeader = String(req.headers['accept'] || '')
    const isStreamReq = acceptHeader.includes('text/event-stream') || req.headers['x-accel-buffering'] === 'no' || (req.url && (req.url.includes('/stream') || req.url.includes('/events') || req.url.includes('/sse')))
    const selectedAgent = isStreamReq ? upstreamStreamAgent : upstreamAgent
    const hasBody = Boolean(req.headers['content-length'] || req.headers['transfer-encoding'])
    const isIdempotent = req.method === 'GET' || req.method === 'HEAD'

    let clientClosed = false, currentUpstream = null, currentStream = null, queueTimer = null
    const cleanup = () => { clientClosed = true; if (queueTimer) clearTimeout(queueTimer); if (currentStream) safeDestroy(currentStream); if (currentUpstream && !res.writableEnded) safeDestroy(currentUpstream) }
    res.once('close', cleanup)
    req.once('error', () => { if (currentUpstream) safeDestroy(currentUpstream) })

    function dispatch(attempt) {
      if (clientClosed || res.destroyed) return
      let queued = true
      if (!isStreamReq && queueTimeoutMs > 0 && attempt === 0) {
        queueTimer = setTimeout(() => { if (queued) { safeDestroy(currentUpstream, new Error('Queue timeout')); if (!res.headersSent) res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' }).end('dsh-lanmode: Upstream connection queue timeout -- server pool saturated') } }, queueTimeoutMs)
        queueTimer.unref?.()
      }
      const upstream = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers: rewrittenHeaders, agent: selectedAgent }, (answer) => {
        if (answer.headers && answer.headers['set-cookie']) { const p = pickDshAuthCookie(answer.headers['set-cookie']); if (p) updateCachedAuthCookie(p) }
        queued = false
        if (queueTimer) { clearTimeout(queueTimer); queueTimer = null }
        if (shouldHandoff({ method: req.method, url: req.url, status: answer.statusCode, token: currentToken() })) {
          answer.resume()
          res.writeHead(303, { 'cache-control': 'no-store', 'location': handoffLocation(req.url, currentToken()), 'referrer-policy': 'no-referrer' }).end()
          return
        }
        if (!patching) {
          transformBridgeResponse(req, res, answer, options, { isH2, prepareClientHeaders: prepHeaders, getTrustedProxyCidrs, setCurrentStream: (s) => { currentStream = s } })
          return
        }
        const parts = []
        answer.on('data', (c) => parts.push(c))
        answer.on('end', () => {
          const done = forceLoopback(Buffer.concat(parts).toString('utf8'))
          if (!done.changed) noteSelfSufficientCore(options.log)
          const body = Buffer.from(done.source, 'utf8')
          const out = { ...answer.headers, 'content-length': String(body.length) }
          delete out['content-encoding']
          res.writeHead(answer.statusCode || 502, isH2 ? filterH2Headers(prepHeaders(out, req)) : prepHeaders(out, req)).end(body)
        })
        answer.on('error', () => { if (!res.writableEnded) res.end() })
      })
      currentUpstream = upstream
      upstream.on('socket', (sock) => { queued = false; if (sock._lanmodeIdleTimer) clearTimeout(sock._lanmodeIdleTimer); if (queueTimer) clearTimeout(queueTimer) })
      upstream.on('error', (err) => {
        if (queueTimer) clearTimeout(queueTimer)
        if (clientClosed || res.destroyed) return
        const code = err?.code || 'UNKNOWN', msg = err?.message || String(err), isReused = Boolean(upstream.reusedSocket)
        const isReset = code === 'ECONNRESET' || code === 'EPIPE' || msg.includes('socket hang up')
        if (isIdempotent && !hasBody && attempt === 0 && !res.headersSent && (Boolean(upstream.reusedSocket) || isReset)) {
          safeDestroy(upstream); purgeFreeSockets(upstreamAgent)
          log(`[bridge] upstream reset on ${isReused ? 'reused' : 'initial'} socket (${code}: ${msg}), retrying ${req.method} ${req.url} (attempt 2)...`)
          dispatch(attempt + 1); return
        }
        log(`[bridge] upstream error (${code}): ${msg} on ${req.method} ${req.url}`)
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end(`dsh-lanmode: Harness backend is not responding (${code}: ${msg})`)
      })
      if (hasBody) req.pipe(upstream); else { req.resume(); upstream.end() }
    }
    dispatch(0)
  }

  const socketTracker = createActiveSocketsRegistry(authManager, deviceRegistry)
  if (options.state) options.state.activeSocketsTracker = socketTracker
  const activeSocketsRegistry = socketTracker.registry

  const upgrade = async (req, socket, head) => {
    let resolvedLanPin = getLanPin(), configuredRef = options.config?.lanPinRef || options.state?.config?.lanPinRef || options.state?.lanPinRef || options.lanPinRef || null
    try { const p = await resolveActivePin(context, options); resolvedLanPin = p.pin; configuredRef = p.configuredRef } catch (err) { noteSuppressed('bridge', err) }
    handleUpgrade(req, socket, head, {
      options, welcome, isPasswordAuth, authManager, deviceRegistry, rewritten, authority, upstreamPort, safeDestroy,
      resolveCoreAuthCookie, updateCachedAuthCookie,
      get browserAuthSecret() { return getBrowserAuthSecret() },
      get trustedProxyCidrs() { return getTrustedProxyCidrs() },
      banList: options.banList,
      get adminRules() { return getAdminRules() },
      get guestRules() { return getGuestRules() },
      get rules() { return getRules() },
      get privilegedExtra() { return getPrivilegedExtra() },
      lanPin: resolvedLanPin, configuredPinRef: configuredRef,
      get unlocked() { return getUnlocked() },
      get tunnelPin() { return getTunnelPin() },
      activeSocketsRegistry,
    })
  }

  const servers = []
  for (const host of hosts) {
    const server = options.tls ? http2.createSecureServer(tlsServerOptions(options.tls), handle) : http.createServer(handle)
    server.on('upgrade', upgrade)
    relaxTimeouts(server, streamTimeoutMs)
    server.on('connection', (s) => { activeConnections++; s.on('close', () => { activeConnections = Math.max(0, activeConnections - 1) }) })
    server.on('error', (err) => { log('Direct listener error on ' + host + ': ' + (err?.message || String(err))) })
    server.listen(options.port, host, () => {
      log('listening on ' + (options.tls ? 'https://' : 'http://') + host + ':' + options.port + ', forwarding to ' + authority
        + (getRules().length ? ', allow rules: ' + getRules().length : ', allow all')
        + (getUnlocked() ? (getLanPin() ? ', PIN required' : '') : ', privileged calls locked'))
    })
    servers.push(server)
  }

  return async () => {
    socketTracker.close(); purgeFreeSockets(upstreamAgent)
    safeDestroy(upstreamAgent); safeDestroy(upstreamStreamAgent)
    await Promise.all(servers.map((s) => new Promise((resolve) => {
      try { s.closeIdleConnections?.(); s.closeAllConnections?.(); s.close(() => resolve()) } catch (_) { resolve() }
    })))
  }
}
