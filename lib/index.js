import { registerDeviceRoutes } from './routes/devices.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerTunnelRoutes } from './routes/tunnel.js'
import { makeSessionCookie, clearSessionCookie } from './auth.js'
import { resolveBrowserAuthSecret } from './dsh-auth-cookie.js'
import { localAddresses } from './tls.js'
import z from '@deepseek-ai/schemastery'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseAllow, allowed, resolveClientRole, verifyAdminAccess, isTrustedSameOrigin } from './access.js'
import { getCategorizedInterfaces } from './network-interfaces.js'
import { checkAssumptions, summarize, registerAttachmentPointsVerifier } from './assumptions.js'
import { registerDiagnosticsRoutes } from './routes/diagnostics.js'
import { registerConfigApi } from './routes/config.js'
import { registerMobileQrTool } from './mobile-tool.js'
import { registerPwaManifestRoute } from './pwa-manifest.js'
import { registerPluginUpdater } from './plugin-updater.js'
import { DeviceRegistry } from './devices.js'
import { AuthManager } from './auth.js'
import { readBanFile } from './bans.js'
import { Config, plainConfig } from './config-schema.js'
import { setupDynamicConfig, updateLiveState } from './config-validator.js'
import { initPushManager } from './push.js'
import { generateCachedQRSvg } from './qr.js'
import { readRootCA } from './tls.js'
import { hostReport, healthPage } from './health.js'
import { startMdnsResponder } from './mdns.js'
import { detectMode } from './mode.js'
import { resolveSecret, clearSecretCache } from './secret.js'
import { raiseListener, createTunnelManager } from './listener-lifecycle.js'
import { applyCommands } from './commands.js'
import { applyLanTuiSettings, buildLanTuiSection } from './tui-settings.js'
import { mobileNavSource } from './mobile-nav.js'

export const name = '@goodandready/dsh-lanmode'
export const inject = {
  webServer: { required: true },
  credentials: { required: false },
}

// Config schema defined in ./config-schema.js (mode: .default('auto'), mdnsName: z, .default('dsh.local'), lanPinRef:, tunnelTokenRef:, lanPin:, tunnelToken:)
// PWA manifest registered via ./pwa-manifest.js (apple-touch-icon, shortcuts, categories, orientation)
export function clientPartsScript() {
  return '<script data-dsh-lanmode-parts="1"></script>'
}

function version() {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.7.17'
  } catch (_) { return '0.7.17' }
}

function mobileStyles() {
  try {
    const cssPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mobile-styles.css')
    return existsSync(cssPath) ? `<style data-dsh-lanmode-mobile="1">${readFileSync(cssPath, 'utf8')}</style>` : ''
  } catch (_) { return '' }
}

let activeCtx = null
function say(message) {
  const logger = activeCtx?.logger || console
  logger.info('[dsh-lanmode] ' + message)
}

function certificateDir(config) {
  if (config.tlsDir) return config.tlsDir
  const home = process.env.DSH_HOME
  return home ? path.join(home, 'dsh-lanmode') : ''
}

export function apply(ctx, config) {
  const debugQr = Boolean(process.env.DEBUG || process.env.DSH_LANMODE_DEBUG_QR)
  activeCtx = ctx
  const unwrapped = plainConfig(config)
  let configSource = (config && Object.keys(config).length > 0) ? 'row' : 'defaults'
  let configWarning = ''
  let effective = { ...unwrapped }
  let onConfigUpdated = async () => {}

  if (configSource === 'defaults') {
    say('no profile config found, running with schema defaults (mode: ' + (effective.mode || 'auto') + ')')
  } else {
    say('config loaded from profile row (mode: ' + (effective.mode || 'auto') + ')')
  }
  if (effective.mode === 'direct' || effective.mode === 'auto') {
    const host = effective.directHost || '0.0.0.0'
    const isWild = host === '0.0.0.0' || host === '::' || host === ''
    const hasAllow = Array.isArray(effective.allow) && effective.allow.length > 0
    const hasPassword = Boolean(effective.passwordAuth)
    if (isWild && !hasAllow && !hasPassword) {
      configWarning = 'Refusing to bind 0.0.0.0 without allow list or passwordAuth — configure allow or passwordAuth, or set directHost to 127.0.0.1'
      say('SECURITY: ' + configWarning)
    }
  }
  const handle = start(ctx, effective, { configSource, configWarning })
  if (handle && typeof handle.onConfigUpdated === 'function') {
    onConfigUpdated = handle.onConfigUpdated
  }
  setupDynamicConfig(ctx, { effective, onConfigUpdated, log: say })
  registerConfigApi(ctx, effective, onConfigUpdated, { state: handle && handle.state })
  return handle
}

export { makeCredentialRef, resolveSecret, clearSecretCache } from './secret.js'
export { applyCommands } from './commands.js'
export { applyLanTuiSettings, buildLanTuiSection } from './tui-settings.js'

function start(ctx, config, meta = {}) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const deviceRegistry = new DeviceRegistry({ filePath: path.join(dshHome, 'dsh-lanmode-devices.json'), log: ctx.logger })
  const pushManager = initPushManager(ctx, { deviceRegistry, dshHome, log: ctx.logger, actionablePush: config.actionablePush, liveProgressWidget: config.liveProgressWidget })
  const banFile = path.join(dshHome, 'dsh-lanmode-bans.json'), banList = readBanFile(banFile, undefined, ctx.logger)
  ctx.effect?.(() => () => deviceRegistry.flush(), 'dsh-lanmode: flush device registry to disk')
  const authManager = new AuthManager({ deviceRegistry, sessionDurationMs: (config.authSessionDays || 30) * 24 * 60 * 60 * 1000 })
  ctx.effect?.(() => () => authManager.destroy(), 'dsh-lanmode: clean up authManager timers')
  let lastSweepErr = null
  const sweepTimer = setInterval(() => { try { authManager.sweepDisabled(config.disabledUsers) } catch (err) { const msg = err?.message || String(err); if (msg !== lastSweepErr) { lastSweepErr = msg; ctx.logger?.warn?.('[dsh-lanmode] sweepDisabled error: ' + msg) } } }, 5000)
  sweepTimer.unref?.()
  ctx.effect?.(() => () => clearInterval(sweepTimer), 'dsh-lanmode: sweep disabled sessions')
  ctx.effect?.(() => () => clearSecretCache(), 'dsh-lanmode: clear secret cache on dispose')

  let mdnsName = (typeof config.mdnsName === 'string' && config.mdnsName.trim().toLowerCase()) || 'dsh.local'
  if (!mdnsName.endsWith('.local')) {
    say(`[dsh-lanmode] Warning: mDNS name "${mdnsName}" must end in .local. Appended: "${mdnsName}.local"`)
    mdnsName = `${mdnsName}.local`
  }

  const pieces = {
    get settings() { return config.settings !== false },
    get randomUuid() { return config.randomUuid !== false },
    get clipboard() { return config.clipboard !== false },
    get mobileEnterSends() { return config.mobileEnterSends === true },
    get actionablePush() { return config.actionablePush === true },
    get networkAutoSwitch() { return config.networkAutoSwitch !== false },
    get passwordAuth() { return Boolean(config.passwordAuth) }, set passwordAuth(v) { config.passwordAuth = Boolean(v) },
    get authUser() { return config.authUser || 'admin' }, set authUser(v) { config.authUser = v || 'admin' },
    get publicHost() { return config.publicHost || '' }, set publicHost(v) { config.publicHost = v || '' },
    get lanUrl() {
      const p = state.listener ? state.listener.port : 3080
      return `${state.listener ? state.listener.scheme : 'https'}://${state.mdnsName || 'dsh.local'}:${p}`
    },
    get wanUrl() {
      if (tunnel?.publicUrl) return tunnel.publicUrl
      return config.tunnelHostname ? `https://${config.tunnelHostname}` : ''
    },
  }

  if (ctx.credentials || typeof ctx?.get === 'function') {
    resolveBrowserAuthSecret(ctx).then((secret) => {
      if (secret) state.browserAuthSecret = secret
    }).catch((err) => { ctx.logger?.warn?.('[dsh-lanmode] resolveBrowserAuthSecret failed: ' + (err?.message || err)) })
  }

  const state = {
    version: version(),
    pushManager, browserAuthSecret: null, dshAuthCookie: '',
    get interfaces() { return getCategorizedInterfaces(state.listener?.hosts || [], { mdnsName: state.mdnsName, mdns: state.mdns }) },
    configSource: meta.configSource || 'defaults', configWarning: meta.configWarning || '',
    mode: config.mode, modeReason: '', listener: null, caCertPath: null,
    unlockPrivileged: config.unlockPrivileged !== false && config.allowPrivileged !== false,
    allowUnprivilegedLan: Boolean(config.allowUnprivilegedLan), lanPin: Boolean(config.lanPin),
    lanPinValue: (typeof config.lanPin === 'string' && config.lanPin.trim()) ? config.lanPin.trim() : null,
    privilegedExtra: Array.isArray(config.privilegedExtra) ? config.privilegedExtra : [],
    tunnelPin: config.tunnelPin !== false,
    get passwordAuth() { return Boolean(config.passwordAuth) }, set passwordAuth(v) { config.passwordAuth = Boolean(v) },
    get authUser() { return config.authUser || 'admin' }, set authUser(v) { config.authUser = v || 'admin' },
    get publicHost() { return config.publicHost || '' }, set publicHost(v) { config.publicHost = v || '' },
    authManager, deviceRegistry, banFile, banList,
    get persistenceDegraded() { return Boolean(deviceRegistry?.persistenceDegraded || banList?.persistenceDegraded) },
    tunnel: null, config, tls: { enabled: false }, caAvailable: false, mdns: false, mdnsName,
    upnp: { enabled: Boolean(config.upnp), active: false, protocol: null, externalPort: null, externalIp: null, error: null },
    pieces, allow: Array.isArray(config.allow) ? config.allow : [],
    rules: parseAllow(config.allow).rules, adminRules: parseAllow(config.adminAllow).rules, guestRules: parseAllow(config.guestAllow).rules,
    assumptions: [],
  }

  // WAN tunnel auto-start: config.tunnel !== 'off' (#48, #373)
  const { tunnel, syncTunnel } = createTunnelManager(ctx, config, state, say)
  ctx.effect?.(() => {
    return () => { tunnel.stop() }
  }, 'dsh-lanmode: WAN tunnel lifecycle')
  state.tunnel = tunnel

  if (config.mdns !== false) {
    ctx.effect?.(() => {
      let addresses = localAddresses(mdnsName).filter((a) =>
        a !== 'localhost' && a !== mdnsName && !a.endsWith('.local') && !/^127\./.test(a) && a !== '::1'
      )
      if (Array.isArray(config.allow) && config.allow.length > 0) {
        const { rules } = parseAllow(config.allow)
        addresses = addresses.filter((addr) => allowed(addr, rules))
      }
      if (addresses.length === 0) {
        say(`[dsh-lanmode] mDNS: all local addresses excluded by allow list (${config.allow.join(', ')}) — ${mdnsName} announcement skipped`)
        state.mdns = false; return
      }
      const stopMdns = startMdnsResponder({ name: mdnsName, port: config.directPort || 3088, addresses, log: say })
      state.mdns = true
      return () => { state.mdns = false; stopMdns() }
    }, 'dsh-lanmode: mDNS responder (' + mdnsName + ')')
  }

  let currentStop = () => {}, listenerAlive = true, activeDirectConfigKey = ''
  const syncListener = async (cfg) => {
    if (!listenerAlive) return
    let mode = cfg.mode || 'auto'
    if (mode === 'auto') {
      const verdict = await detectMode({ addresses: localAddresses(), port: ctx.webServer && ctx.webServer.port, directPort: cfg.directPort || 3088 })
      mode = verdict.mode; state.mode = mode; state.modeReason = verdict.reason
      say('auto mode selected: ' + mode + ' — ' + verdict.reason)
    } else {
      state.mode = mode; state.modeReason = 'configured in settings'
    }
    const rawLanPin = cfg.lanPin ? String(cfg.lanPin).trim() : ''
    const resolvedLanPin = await resolveSecret(ctx, cfg.lanPinRef, rawLanPin)
    const lanPin = resolvedLanPin ? String(resolvedLanPin).trim() : ''
    state.lanPin = Boolean(lanPin || cfg.lanPinRef); state.lanPinValue = lanPin || null

    if (mode !== 'direct') {
      if (currentStop) { const fn = currentStop; currentStop = () => {}; state.listener = null; activeDirectConfigKey = ''; await Promise.resolve(fn()) }
      syncTunnel(cfg); return
    }
    const host = cfg.directHost || '0.0.0.0'
    const isWild = host === '0.0.0.0' || host === '::' || host === ''
    const { rules } = parseAllow(cfg.allow)
    if (isWild && rules.length === 0 && !cfg.passwordAuth) {
      if (currentStop) { const fn = currentStop; currentStop = () => {}; state.listener = null; activeDirectConfigKey = ''; await Promise.resolve(fn()) }
      state.listener = null
      state.modeReason = 'Refused to bind ' + (host || '0.0.0.0') + ' without allow list or passwordAuth (fail-closed guard)'
      say('SECURITY: Refusing to bind ' + (host || '0.0.0.0') + ' without allow list or passwordAuth — configure allow or passwordAuth, or set directHost to 127.0.0.1')
      syncTunnel(cfg); return
    }
    const directKey = JSON.stringify({ mode, host: cfg.directHost, port: cfg.directPort, allow: cfg.allow, adminAllow: cfg.adminAllow, guestAllow: cfg.guestAllow, tls: cfg.tls, passwordAuth: cfg.passwordAuth, lanPin, lanPinRef: cfg.lanPinRef })
    if (directKey === activeDirectConfigKey) { syncTunnel(cfg); return }
    if (currentStop) { const fn = currentStop; currentStop = () => {}; state.listener = null; await Promise.resolve(fn()) }
    if (!listenerAlive) return
    currentStop = await raiseListener(ctx, cfg, state, say)
    activeDirectConfigKey = directKey
    syncTunnel(cfg)
  }

  ctx.effect?.(() => {
    listenerAlive = true
    syncListener(config).catch((err) => say('error initializing listener: ' + String(err.message || err)))
    return () => {
      listenerAlive = false
      if (currentStop) { const fn = currentStop; currentStop = () => {}; Promise.resolve(fn()).catch((err) => { say('error stopping listener: ' + String(err?.message || err)) }) }
      state.listener = null; activeDirectConfigKey = ''
    }
  }, 'dsh-lanmode: direct bridge listener')

  registerAttachmentPointsVerifier(ctx, state, say)
  registerMobileQrTool(ctx, state)
  if (config.pwa !== false) registerPwaManifestRoute(ctx)
  if (config.diagnostics !== false) {
  registerDiagnosticsRoutes(ctx, {
      state, config, certificateDir, readRootCA, hostReport, healthPage, generateCachedQRSvg,
      routes: { health: '/dsh-lanmode/health', caCert: '/dsh-lanmode/ca.crt', manifest: '/dsh-lanmode/manifest.json', qr: '/dsh-lanmode/qr', probe: '/dsh-lanmode/probe' /* probeResult */ },
    })
  }
  registerDeviceRoutes(ctx, { state, config, deviceRegistry, pushManager, resolveClientRole, verifyAdminAccess, isTrustedSameOrigin, routes: { devices: '/dsh-lanmode/devices', revoke: '/dsh-lanmode/devices/revoke', killAll: '/dsh-lanmode/devices/kill-all', nickname: '/dsh-lanmode/devices/nickname' } })
  registerAuthRoutes(ctx, { state, config, authManager, resolveSecret, makeSessionCookie, clearSessionCookie, isTrustedSameOrigin, routes: { login: '/dsh-lanmode/auth/login', logout: '/dsh-lanmode/auth/logout', session: '/dsh-lanmode/auth/session' } })
  registerTunnelRoutes(ctx, { state, config, tunnel, resolveSecret, resolveClientRole, verifyAdminAccess, isTrustedSameOrigin, routes: { status: '/dsh-lanmode/tunnel', toggle: '/dsh-lanmode/tunnel/toggle' } })


  // TUI and CLI commands integration (#487)
  ctx.inject?.(['commands'], (cmdCtx) => {
    applyCommands(cmdCtx, {
      state,
      config: () => (typeof state.getSnapshot === 'function' ? state.getSnapshot() : state),
    })
  })
  ctx.inject?.(['tuiSettingsSections'], (tuiCtx) => {
    applyLanTuiSettings(tuiCtx, { state, config })
  })

  let shimSrc = '', navScript = ''
  try { shimSrc = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'shim.js'), 'utf8') } catch (err) { ctx.logger?.warn?.('[dsh-lanmode] Failed to read shim.js: ' + (err?.message || err)) }
  try { navScript = '<script data-dsh-lanmode-nav="1">' + mobileNavSource() + '</script>' } catch (err) { ctx.logger?.warn?.('[dsh-lanmode] Failed to generate mobile nav: ' + (err?.message || err)) }

  ctx.effect?.(() => ctx.webServer.tapIndex((html) => {
    if (html.includes('data-dsh-lanmode')) return html
    const pwa = (config.pwa !== false) ? '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="theme-color" content="#1e1e2e"><link rel="apple-touch-icon" href="/favicon.ico"><link rel="manifest" href="/dsh-lanmode/manifest.json">' : ''
    const script = '<script data-dsh-lanmode="1">window.__DSH_LANMODE__=' + JSON.stringify(pieces) + ';' + shimSrc + '</script>'
    const insert = clientPartsScript() + pwa + mobileStyles() + script + navScript
    const match = html.match(/<head[^>]*>/i)
    if (!match) return insert + html
    const at = match.index + match[0].length
    return html.slice(0, at) + insert + html.slice(at)
  }), 'dsh-lanmode: inject shim and PWA in index.html')

  ctx.effect?.(() => registerPluginUpdater(ctx, {
    packageName: '@goodandready/dsh-lanmode',
    endpoint: '/api/dsh-lanmode/update',
    manifestUrl: new URL('../package.json', import.meta.url),
    state, config,
    resolveClientRole: (ip, rules) => resolveClientRole(ip, rules ?? { adminRules: state.adminRules, guestRules: state.guestRules, defaultRules: state.rules }),
  }), 'dsh-lanmode: one-click plugin updater')

  return {
    state,
    onConfigUpdated: async (updatedCfg) => {
      const activeRef = updatedCfg?.lanPinRef !== undefined ? updatedCfg.lanPinRef : config.lanPinRef
      const rawFallback = updatedCfg?.lanPin !== undefined ? updatedCfg.lanPin : config.lanPin
      if (activeRef) {
        try {
          const res = await resolveSecret(ctx, activeRef, rawFallback)
          const val = res ? String(res).trim() : (rawFallback ? String(rawFallback).trim() : null)
          if (val) { state.lanPinValue = val; state.lanPin = true }
        } catch (err) {
          say('[dsh-lanmode] failed to resolve lanPinRef: ' + (err?.message || err))
        }
      } else if (updatedCfg?.lanPin !== undefined) {
        const raw = updatedCfg.lanPin ? String(updatedCfg.lanPin).trim() : null
        state.lanPinValue = raw; state.lanPin = Boolean(raw)
      }
      if (authManager && (updatedCfg?.authSessionDays !== undefined || config.authSessionDays !== undefined)) {
        authManager.setSessionDurationDays(updatedCfg?.authSessionDays !== undefined ? updatedCfg.authSessionDays : config.authSessionDays)
      }
      updateLiveState(state, config, updatedCfg)
      syncListener(config).then(() => syncTunnel(config)).catch((err) => say('error applying new settings: ' + String(err.message || err)))
    },
  }
}
