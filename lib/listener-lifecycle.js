import path from 'node:path'
import { plainConfig } from './config-schema.js'
import { bindAddresses } from './bind.js'
import { parseAllow } from './access.js'
import { prepareListenerTls } from './listener-tls.js'
import { loadTlsSites } from './sni.js'
import { startDirectBridge } from './bridge.js'
import { UpnpGatewayManager } from './upnp.js'
import { CloudflareTunnel } from './tunnel.js'
import { resolveSecret } from './secret.js'
import { detectMode } from './mode.js'
import { localAddresses } from './tls.js'
import { writeBanFile } from './bans.js'
import { ensurePortAllowed } from './firewall.js'

function certificateDir(config) {
  if (config.tlsDir) return config.tlsDir
  const home = process.env.DSH_HOME
  return home ? path.join(home, 'dsh-lanmode') : ''
}

export async function raiseListener(ctx, config, state, say) {
  const unwrapped = plainConfig(config)
  const port = unwrapped.directPort || 3088
  const { hosts, shared } = bindAddresses(unwrapped, ctx.webServer && ctx.webServer.port)
  if (shared) say('port ' + port + ' is bound to loopback by harness; listening on: ' + hosts.join(', '))
  const { rules, dropped } = parseAllow(unwrapped.allow)
  if (dropped.length) say('unparsed allow entries: ' + dropped.join(', '))
  const { rules: adminRules } = parseAllow(unwrapped.adminAllow)
  const { rules: guestRules } = parseAllow(unwrapped.guestAllow)
  state.rules = rules; state.adminRules = adminRules; state.guestRules = guestRules
  const lanPin = (unwrapped.lanPin ? String(unwrapped.lanPin).trim() : null) || state.lanPinValue || null
  const unlocked = unwrapped.unlockPrivileged !== false
  const { tls, ok } = await prepareListenerTls(unwrapped, state, certificateDir(unwrapped), say)
  if (!ok) return () => {}
  if (tls) tls.sites = loadTlsSites(unwrapped.tlsSites, say)
  state.listener = { scheme: tls ? 'https' : 'http', hosts, port }
  state.unlockPrivileged = unlocked
  state.allowUnprivilegedLan = Boolean(unwrapped.allowUnprivilegedLan)
  state.lanPin = Boolean(lanPin)
  state.lanPinValue = lanPin || null

  if (unwrapped.mode === 'direct' || state.mode === 'direct') {
    ensurePortAllowed(port).then((res) => {
      if (res?.managed && res?.open) {
        say('firewall: ' + res.detail)
      } else if (res && !res.open && res.detail) {
        say('firewall notice: ' + res.detail)
      }
    }).catch((e) => { ctx.logger?.warn?.(`[dsh-lanmode] firewall: ${e?.message || e}`) })
  }

  const stopBridge = await startDirectBridge(ctx, {
    port, hosts, allow: unwrapped.allow, adminAllow: unwrapped.adminAllow, guestAllow: unwrapped.guestAllow,
    trustedProxyCidrs: unwrapped.trustedProxyCidrs,
    autoAuth: unwrapped.autoAuth !== false, unlockPrivileged: unlocked,
    allowUnprivilegedLan: Boolean(unwrapped.allowUnprivilegedLan), lanPin,
    lanPinRef: unwrapped.lanPinRef, lanPinValue: state.lanPinValue,
    dshAuthCookie: () => state.dshAuthCookie || '',
    onAuthCookie: (c) => { if (c && c !== state.dshAuthCookie) state.dshAuthCookie = c },
    browserAuthSecret: unwrapped.browserAuthSecret || '',
    token: unwrapped.token || '', streamTimeoutMs: unwrapped.streamTimeoutMs,
    tls: tls || undefined, log: say, version: unwrapped.version || '0.7.17', state,
    passwordAuth: unwrapped.passwordAuth, authManager: state.authManager,
    deviceRegistry: state.deviceRegistry, banList: state.banList, banFile: state.banFile,
    guestDenyExtra: unwrapped.guestDenyExtra,
    privilegedExtra: unwrapped.privilegedExtra, config: unwrapped,
    persistBans: () => writeBanFile(state.banFile, state.banList, undefined, ctx.logger),
  })

  let upnpMgr = null
  if (unwrapped.upnp) {
    try {
      upnpMgr = new UpnpGatewayManager({ port, externalPort: unwrapped.externalPort || port, enabled: true, log: say })
      upnpMgr.start().then(() => { state.upnp = upnpMgr.getStatus() }).catch((err) => {
        state.upnp = { enabled: true, active: false, protocol: null, externalPort: null, externalIp: null, error: err.message }
      })
      state.upnp = upnpMgr.getStatus()
    } catch (err) { say('upnp init failed: ' + (err?.message || err)) }
  } else {
    state.upnp = { enabled: false, active: false, protocol: null, externalPort: null, externalIp: null, error: null }
  }

  return async () => {
    if (upnpMgr) {
      try { await upnpMgr.stop() } catch (err) { say('upnp stop failed: ' + (err?.message || err)) }
      state.upnp = { enabled: false, active: false, protocol: null, externalPort: null, externalIp: null, error: null }
    }
    return stopBridge()
  }
}

export function createTunnelManager(ctx, config, state, say) {
  const tunnel = new CloudflareTunnel({
    token: config.tunnelToken,
    mode: config.tunnel || 'quick',
    hostname: config.tunnelHostname || null,
    log: say,
  })
  tunnel.on('error', (err) => { say('[dsh-lanmode:tunnel] ' + (err?.message || err)) })
  let tunnelAlive = true

  const syncTunnel = (cfg = config) => {
    if (!tunnelAlive) return
    const mode = cfg.tunnel || 'off'
    if (mode === 'off') { if (tunnel.status !== 'stopped') tunnel.stop(); return }
    const listenerMode = state.mode || cfg.mode || 'auto'
    if (listenerMode === 'direct' && !state.listener) {
      if (tunnel.status !== 'stopped') tunnel.stop()
      say('[dsh-lanmode:tunnel] Refusing to start tunnel: direct listener is not active (fail-closed)')
      return
    }
    resolveSecret(ctx, cfg.tunnelTokenRef, cfg.tunnelToken).then((token) => {
      if (!tunnelAlive) return
      if (listenerMode === 'direct' && !state.listener) {
        if (tunnel.status !== 'stopped') tunnel.stop()
        return
      }
      const port = state.listener ? state.listener.port : (ctx.webServer?.port || 3088)
      const scheme = state.listener ? state.listener.scheme : 'http'
      const originServerName = state.mdnsName || 'dsh.local'
      const caPool = state.caCertPath || null
      const hostname = cfg.tunnelHostname || null
      tunnel.start({ port, scheme, originServerName, caPool, mode, token, hostname }).catch((err) => {
        say('[dsh-lanmode:tunnel] ' + (err?.message || err))
      })
    }).catch((err) => say('[dsh-lanmode:tunnel] Secret resolution failed: ' + (err?.message || err)))
  }



  return { tunnel, syncTunnel }
}
