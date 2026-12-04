export const CONNECTION_BUNDLE = '/plugins/@deepseek-ai/dsh-client-connection/client.js'
const COMPUTED = 'isLoopback: pageLocation === void 0 || isLoopbackHostname(pageLocation.hostname),'
const ALWAYS = 'isLoopback: true,'

export function isConnectionBundle(url) {
  const path = String(url ?? '').split('?')[0]
  return path === CONNECTION_BUNDLE
}

export function forceLoopback(source) {
  const text = String(source)
  if (!text.includes(COMPUTED)) return { source: text, changed: false }
  return { source: text.replace(COMPUTED, ALWAYS), changed: true }
}
