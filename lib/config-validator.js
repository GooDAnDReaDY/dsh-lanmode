import { noteSuppressed } from './best-effort.js'
// Validation, lifecycle persistence and state update helpers for dsh-lanmode configuration.
// Zero hardcoded Cyrillic characters.

import { parseRule, parseAllow } from './access.js'
import { Config, plainConfig } from './config-schema.js'

const BOOLEAN_KEYS = new Set(['settings', 'randomUuid', 'clipboard', 'mdns', 'pwa', 'mobileEnterSends', 'unlockPrivileged', 'tunnelPin', 'passwordAuth', 'adaptiveCompression', 'diagnostics', 'tailscaleFunnel', 'dataSaver', 'liveProgressWidget'])

const STRING_KEYS = new Set(['directHost', 'mdnsName', 'tlsDir', 'tlsCert', 'tlsKey', 'lanPin', 'lanPinRef', 'tunnelToken', 'tunnelTokenRef', 'tunnelHostname', 'authUser', 'authPassword', 'authPasswordRef', 'publicHost'])

const STRING_ARRAY_KEYS = new Set(['tlsHosts', 'privilegedExtra', 'disabledUsers'])

const CIDR_ARRAY_KEYS = new Set(['allow', 'adminAllow', 'guestAllow', 'trustedProxyCidrs'])

const VALID_MODES = new Set(['auto', 'direct', 'proxy', 'disabled'])
const VALID_TLS = new Set(['off', 'self-signed', 'files'])
const VALID_TUNNEL = new Set(['off', 'quick', 'named'])

export function validateConfigPatch(patch, effective = {}, schemaKeys = []) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { valid: false, errors: [{ key: '', error: 'Body must be a JSON object' }] }
  }

  const errors = []
  const schemaSet = new Set(schemaKeys)

  for (const [key, value] of Object.entries(patch)) {
    if (schemaSet.size > 0 && !schemaSet.has(key)) {
      errors.push({ key, error: 'Unknown config key' })
      continue
    }

    if (key === 'mode') {
      if (typeof value !== 'string' || !VALID_MODES.has(value)) {
        errors.push({ key, error: `Invalid mode '${value}', expected: auto, direct, proxy, disabled` })
      }
      continue
    }

    if (key === 'tls') {
      if (typeof value !== 'string' || !VALID_TLS.has(value)) {
        errors.push({ key, error: `Invalid tls mode '${value}', expected: off, self-signed, files` })
      }
      continue
    }

    if (key === 'tunnel') {
      if (typeof value !== 'string' || !VALID_TUNNEL.has(value)) {
        errors.push({ key, error: `Invalid tunnel mode '${value}', expected: off, quick, named` })
      }
      continue
    }

    if (key === 'directPort') {
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        errors.push({ key, error: `Invalid port ${value}, expected integer between 1 and 65535` })
      }
      continue
    }

    if (key === 'authSessionDays') {
      if (!Number.isInteger(value) || value < 1) {
        errors.push({ key, error: `Invalid authSessionDays ${value}, expected integer >= 1` })
      }
      continue
    }

    if (key === 'streamTimeoutMs') {
      if (!Number.isInteger(value) || value < 0) {
        errors.push({ key, error: `Invalid streamTimeoutMs ${value}, expected integer >= 0` })
      }
      continue
    }

    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value !== 'boolean') {
        errors.push({ key, error: `Expected boolean for '${key}', got ${typeof value}` })
      }
      continue
    }

    if (STRING_KEYS.has(key)) {
      if (typeof value !== 'string') {
        errors.push({ key, error: `Expected string for '${key}', got ${typeof value}` })
      }
      continue
    }

    if (STRING_ARRAY_KEYS.has(key)) {
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
        errors.push({ key, error: `Expected array of strings for '${key}'` })
      }
      continue
    }

    if (CIDR_ARRAY_KEYS.has(key)) {
      if (!Array.isArray(value)) {
        errors.push({ key, error: `Expected array of CIDR strings for '${key}'` })
        continue
      }
      for (const item of value) {
        if (typeof item !== 'string' || parseRule(item) === null) {
          errors.push({ key, error: `Invalid CIDR or IP rule '${item}' in '${key}'` })
        }
      }
      continue
    }

    if (key === 'tlsSites') {
      if (!Array.isArray(value)) {
        errors.push({ key, error: `Expected array of TLS site objects for '${key}'` })
        continue
      }
      let bad = false
      for (const item of value) {
        if (!item || typeof item !== 'object' || typeof item.host !== 'string' || typeof item.cert !== 'string' || typeof item.key !== 'string') {
          errors.push({ key, error: `Expected array of TLS site objects with string host, cert, and key for '${key}'` })
          bad = true
          break
        }
      }
      if (bad) continue
    }

    if (Config && Config.dict && Config.dict[key]) {
      try {
        Config.dict[key](value)
      } catch (schemaErr) {
        errors.push({ key, error: schemaErr?.message || String(schemaErr) })
        continue
      }
    }
  }

  return { valid: errors.length === 0, errors }
}

export function isRestartRequired(patch, effective = {}) {
  const RESTART_KEYS = ['directPort', 'directHost', 'tls', 'tlsDir', 'tlsCert', 'tlsKey', 'tlsHosts', 'tlsSites', 'mode']
  for (const key of RESTART_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      if (JSON.stringify(patch[key]) !== JSON.stringify(effective[key])) {
        return true
      }
    }
  }
  return false
}

export async function persistConfigDurable(ctx, newConfig, access = {}) {
  if (typeof access?.persistConfig === 'function') {
    try {
      await access.persistConfig(newConfig)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  }

  const fiber = ctx?.fiber || ctx?.scope
  let persisted = false

  const loader = ctx?.get?.('loader') || ctx?.loader
  if (loader && typeof loader.update === 'function' && fiber?.entry?.id) {
    try {
      await loader.update(fiber.entry.id, { config: { ...newConfig } })
      persisted = true
    } catch (err) {
      return { ok: false, error: 'Loader update failed: ' + (err?.message || err) }
    }
  }

  if (!persisted && fiber?.entry?.parent?.tree && typeof fiber.entry.parent.tree.write === 'function') {
    const prevEntryConfig = fiber.entry.options?.config
    try {
      const simplify = fiber.runtime?.Config?.['simplify']
      fiber.entry.options.config = simplify ? simplify(newConfig) : { ...newConfig }
      fiber.entry.parent.tree.write()
      persisted = true
    } catch (err) {
      if (fiber.entry?.options) {
        fiber.entry.options.config = prevEntryConfig
      }
      return { ok: false, error: 'Loader entry tree write failed: ' + (err?.message || err) }
    }
  }

  const settingsSvc = ctx?.get?.('settings') || ctx?.settings
  if (!persisted && settingsSvc && typeof settingsSvc.set === 'function') {
    try {
      for (const ns of NAMESPACES) {
        await settingsSvc.set(ns, newConfig)
      }
      persisted = true
    } catch (err) {
      return { ok: false, error: 'Settings service set failed: ' + (err?.message || err) }
    }
  }

  if (!persisted) {
    if (!ctx?.registry && !ctx?.loader && !fiber) {
      return { ok: true, standalone: true }
    }
    return { ok: false, error: 'No durable config persistence provider available' }
  }

  return { ok: true }
}

/**
 * Resolves an immutable, validated configuration snapshot from raw config,
 * updated delta, and optional previous state.
 *
 * @param {object} config - Base plugin configuration
 * @param {object} updatedCfg - Partial configuration delta/patch
 * @param {object} prevState - Previous runtime state
 * @returns {object} Frozen immutable snapshot of derived configuration
 */
export function resolveConfigSnapshot(config = {}, updatedCfg = {}, prevState = {}) {
  const e = { ...config, ...updatedCfg }
  const rules = parseAllow(e.allow).rules
  const adminRules = parseAllow(e.adminAllow).rules
  const guestRules = parseAllow(e.guestAllow).rules
  let lanPinValue = null, lanPin = false
  if (e.lanPinRef) {
    lanPinValue = updatedCfg?.lanPinValue !== undefined ? (updatedCfg.lanPinValue || null) : (!prevState.lanPinValue && e.lanPin ? String(e.lanPin).trim() : (prevState.lanPinValue || null))
    lanPin = Boolean(lanPinValue || e.lanPin || e.lanPinRef)
  } else {
    const raw = updatedCfg.lanPin !== undefined ? updatedCfg.lanPin : e.lanPin
    const str = (raw && typeof raw === 'string') ? raw.trim() : (raw === true ? (prevState.lanPinValue || null) : null)
    lanPinValue = str
    lanPin = Boolean(str || raw === true)
  }
  const hasLan = (rules || []).some((r) => r.bytes && ((r.bytes[0] === 192 && r.bytes[1] === 168) || r.bytes[0] === 10 || (r.bytes[0] === 172 && r.bytes[1] >= 16 && r.bytes[1] <= 31)))
  const securityWarnings = []
  if (hasLan && !((adminRules && adminRules.length > 0) || Boolean(e.passwordAuth) || lanPin)) {
    securityWarnings.push('LAN subnets configured without adminAllow, passwordAuth, or lanPin: non-loopback clients default to guest role')
  }
  return Object.freeze({
    mode: updatedCfg.mode || prevState.mode || config.mode || 'auto',
    allow: Array.isArray(e.allow) ? e.allow : [],
    rules, adminRules, guestRules,
    trustedProxyCidrs: e.trustedProxyCidrs || ['127.0.0.0/8', '::1/128'],
    networkAutoSwitch: 'networkAutoSwitch' in updatedCfg ? Boolean(updatedCfg.networkAutoSwitch) : Boolean(e.networkAutoSwitch ?? prevState.networkAutoSwitch ?? true),
    unlockPrivileged: typeof e.unlockPrivileged === 'boolean' ? e.unlockPrivileged : (e.allowPrivileged !== false),
    passwordAuth: Boolean(e.passwordAuth),
    authUser: e.authUser || 'admin',
    authPassword: e.authPassword || '',
    lanPin, lanPinValue,
    privilegedExtra: Array.isArray(e.privilegedExtra) ? e.privilegedExtra : [],
    tunnelPin: e.tunnelPin !== false,
    tunnelToken: e.tunnelToken || '',
    tunnelHostname: e.tunnelHostname || '',
    publicHost: e.publicHost || '',
    tailscaleFunnel: Boolean(e.tailscaleFunnel),
    dataSaver: Boolean(e.dataSaver),
    liveProgressWidget: Boolean(e.liveProgressWidget),
    securityWarnings,
    mdnsName: updatedCfg.mdnsName || e.mdnsName || prevState.mdnsName || 'dsh.local',
    authSessionDays: updatedCfg?.authSessionDays !== undefined ? updatedCfg.authSessionDays : e.authSessionDays,
  })
}

export function updateLiveState(state, config, updatedCfg) {
  Object.assign(config, updatedCfg)
  const s = resolveConfigSnapshot(config, updatedCfg, state)
  const safe = (p, v) => {
    try {
      const d = Object.getOwnPropertyDescriptor(state, p)
      if (!d || d.writable || d.set) state[p] = v
    } catch (err) { noteSuppressed('config-validator', err) }
  }
  for (const k of ['mode', 'unlockPrivileged', 'passwordAuth', 'authUser', 'authPassword', 'lanPinValue', 'lanPin', 'privilegedExtra', 'tunnelPin', 'tunnelToken', 'tunnelHostname', 'publicHost', 'tailscaleFunnel', 'dataSaver', 'liveProgressWidget']) {
    safe(k, s[k])
  }
  state.allow = Array.isArray(config.allow) ? config.allow : []
  state.rules = s.rules
  state.adminRules = s.adminRules
  state.guestRules = s.guestRules
  state.trustedProxyCidrs = s.trustedProxyCidrs
  if (state.pushManager && 'actionablePush' in updatedCfg) state.pushManager.actionablePush = Boolean(updatedCfg.actionablePush)
  if (state.pushManager && 'liveProgressWidget' in updatedCfg) state.pushManager.liveProgressWidget = Boolean(updatedCfg.liveProgressWidget)
  if ('networkAutoSwitch' in updatedCfg) state.networkAutoSwitch = s.networkAutoSwitch
  state.securityWarnings = [...s.securityWarnings]
  if (updatedCfg.mdnsName) safe('mdnsName', s.mdnsName)
  if (state?.authManager && s.authSessionDays !== undefined) {
    if (typeof state.authManager.setSessionDurationDays === 'function') state.authManager.setSessionDurationDays(s.authSessionDays)
    else {
      const d = Number(s.authSessionDays)
      if (Number.isFinite(d) && d > 0) state.authManager.sessionDurationMs = Math.round(d * 86400000)
    }
  }
  safe('currentSnapshot', s)
  if (typeof state.getSnapshot !== 'function') state.getSnapshot = () => state.currentSnapshot || s
  return s
}

export const NAMESPACES = ['@goodandready/dsh-lanmode', 'dsh-lanmode']

export function extractConfigPayload(p) {
  if (!p || typeof p !== 'object') return null
  if (NAMESPACES.includes(p.ns)) return p.value || p.config || p
  for (const ns of NAMESPACES) if (p[ns] && typeof p[ns] === 'object') return p[ns]
  if (p.mode !== undefined || p.tls !== undefined || p.tlsCert !== undefined || p.tlsKey !== undefined || p.directPort !== undefined || p.directHost !== undefined || p.allow !== undefined || p.lanPin !== undefined || p.lanPinRef !== undefined || p.passwordAuth !== undefined) return p
  return null
}

export function readSettingsService(service) {
  if (!service) return null
  try {
    if (typeof service.describe === 'function') {
      const rows = service.describe()
      if (Array.isArray(rows)) {
        const found = rows.find((r) => NAMESPACES.includes(r?.ns))
        if (found?.value && typeof found.value === 'object') return found.value
      }
    }
    if (typeof service.get === 'function') {
      for (const ns of NAMESPACES) {
        const val = service.get(ns)
        if (val && typeof val === 'object') return val
      }
    }
  } catch (err) { noteSuppressed('config-validator.backup-read', err) }
  return null
}

export function setupDynamicConfig(ctx, { effective, onConfigUpdated, log = () => {} }) {
  let settingsSvc = null

  const applyUpdate = (candidate) => {
    let raw = null
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      raw = extractConfigPayload(candidate)
    }
    if (!raw && settingsSvc) raw = readSettingsService(settingsSvc)
    if (!raw && ctx?.config && typeof ctx.config === 'object') {
      raw = ctx.config
    }
    if (!raw || typeof raw !== 'object') return false

    const rawPlain = plainConfig(raw)
    const patchValidation = validateConfigPatch(rawPlain, effective)
    if (!patchValidation.valid) {
      log('Dynamic config patch validation failed: ' + patchValidation.errors.map((e) => e.key + ': ' + e.error).join('; '))
      return false
    }

    const merged = { ...effective, ...rawPlain }
    let validated = null
    try {
      validated = plainConfig(Config(plainConfig(merged)))
    } catch (err) {
      log('Dynamic config schema validation failed: ' + String(err?.message || err))
      return false
    }

    let changed = false
    for (const key of Object.keys(validated)) {
      if (JSON.stringify(effective[key]) !== JSON.stringify(validated[key])) {
        changed = true
      }
      effective[key] = validated[key]
    }
    if (changed && typeof onConfigUpdated === 'function') {
      onConfigUpdated(effective)
    }
    return changed
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (sctx) => {
      settingsSvc = sctx.settings ?? sctx.get?.('settings') ?? null
      applyUpdate()
    })
  } else if (ctx.settings || ctx.get?.('settings')) {
    settingsSvc = ctx.settings || ctx.get('settings')
    applyUpdate()
  }

  const unbinds = []
  const registerEvents = () => {
    if (typeof ctx.on !== 'function') return
    const add = (ev, fn) => {
      const d = ctx.on(ev, fn)
      if (typeof d === 'function') unbinds.push(d)
      else if (typeof ctx.off === 'function') unbinds.push(() => ctx.off(ev, fn))
    }
    add('loader/volatile-update', (target, patch) => {
      if (Array.isArray(target)) {
        applyUpdate()
      } else if (typeof target === 'string') {
        if (NAMESPACES.includes(target) || !target) applyUpdate(patch)
      } else if (target && typeof target === 'object') {
        applyUpdate(target)
      } else {
        applyUpdate()
      }
    })
    add('settings/document-updated', (ns, doc) => {
      if (!ns || NAMESPACES.includes(ns)) applyUpdate(doc)
    })
    add('config', (cfg) => applyUpdate(cfg))
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      registerEvents()
      return () => {
        for (const u of unbinds) { try { u() } catch (err) { noteSuppressed('config-validator.unbind', err) } }
        unbinds.length = 0
      }
    }, 'dsh-lanmode: dynamic config watcher')
  } else {
    registerEvents()
  }

  return () => {
    for (const u of unbinds) { try { u() } catch (err) { noteSuppressed('config-validator.unbind', err) } }
    unbinds.length = 0
    settingsSvc = null
  }
}
