import { verifyAdminAccess, isLoopbackAddress } from '../access.js'
import { clientIp } from '../bridge-utils.js'
import { verifyLanPin } from '../privileged.js'
import { resolveSecret } from '../secret.js'
import { mintDshAuthCookie, hasCoreAuthCookie } from '../dsh-auth-cookie.js'

export function denyUnlessAdmin(req, res, authManager, passwordOn, remote, role, bridgeOptions = {}) {
  const auth = verifyAdminAccess(req, {
    state: { authManager, passwordAuth: passwordOn, lanPinValue: bridgeOptions.lanPinValue, lanPin: bridgeOptions.lanPin },
    config: { passwordAuth: passwordOn, lanPin: bridgeOptions.lanPin },
    clientIp: remote,
    role,
  })
  if (!auth.ok) {
    res.writeHead(auth.status || 403, { 'content-type': 'application/json; charset=utf-8', ...(auth.headers || {}) })
    res.end(JSON.stringify({ error: auth.error }))
    return false
  }
  return true
}

export function prepareClientHeaders(headers, req, env) {
  const out = { ...headers }
  const secret = env.getBrowserAuthSecret()
  if (!secret || !req?.headers?.host || hasCoreAuthCookie(req.headers.cookie, req.headers.host)) return out
  const remote = clientIp(req, env.getTrustedProxyCidrs())
  if (!isLoopbackAddress(remote)) {
    if (env.isPasswordAuth() && env.authManager && !env.authManager.validateSession(env.authManager.extractToken(req))) return out
    const pin = env.getLanPin()
    if (pin && !verifyLanPin(req.headers, pin)) return out
    if (!env.getAllowUnprivilegedLan() && !pin && !env.isPasswordAuth()) return out
  }
  const clientMint = mintDshAuthCookie(req.headers.host, secret)
  if (clientMint) {
    const existing = out['set-cookie']
    const cookies = existing ? (Array.isArray(existing) ? [...existing] : [existing]) : []
    if (!cookies.some(c => typeof c === 'string' && c.startsWith(clientMint.name + '='))) {
      cookies.push(clientMint.setCookie)
      out['set-cookie'] = cookies.length === 1 ? cookies[0] : cookies
    }
  }
  return out
}

export async function resolveActivePin(context, options) {
  const configuredPinRef = options.config?.lanPinRef || options.state?.config?.lanPinRef || options.state?.lanPinRef || options.lanPinRef || null
  const fallbackPin = options.config?.lanPin || options.state?.config?.lanPin || (typeof options.lanPin === 'string' ? options.lanPin : '') || ''
  if (configuredPinRef) {
    try {
      const res = await resolveSecret(context, configuredPinRef, fallbackPin)
      const resolved = res ? String(res).trim() : (fallbackPin ? String(fallbackPin).trim() : null)
      if (options.state) { options.state.lanPinValue = resolved; options.state.lanPin = Boolean(resolved || configuredPinRef) }
      return { pin: resolved, configuredRef: configuredPinRef }
    } catch (_) {
      const resolved = fallbackPin ? String(fallbackPin).trim() : null
      if (options.state) { options.state.lanPinValue = resolved; options.state.lanPin = Boolean(resolved || configuredPinRef) }
      return { pin: resolved, configuredRef: configuredPinRef }
    }
  }
  const staticPin = options.state?.lanPinValue !== undefined ? options.state.lanPinValue : (typeof options.lanPin === 'function' ? options.lanPin() : options.lanPin)
  return { pin: staticPin ? String(staticPin).trim() : null, configuredRef: null }
}
