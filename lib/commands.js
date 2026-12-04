// CLI slash commands for headless terminal usage (#487).
import { generateAsciiQR } from './qr.js'

export function applyCommands(ctx, deps) {
  const service = ctx.commands || ctx.get?.('commands')
  if (!service || typeof service.register !== 'function') return

  service.register({
    name: 'lan',
    description: 'LAN Mode status, QR code, and PIN security',
    input: { hint: 'status | qr | pin' },
    handler: async (invocation) => {
      const raw = (invocation?.rawInput || '').trim()
      const verb = (raw.split(/\\s+/)[0] || 'status').toLowerCase()
      const state = typeof deps.state === 'function' ? deps.state() : deps.state
      const config = typeof deps.config === 'function' ? deps.config() : deps.config

      switch (verb) {
        case 'status': {
          const listener = state?.listener
          const scheme = listener?.scheme || 'http'
          const hosts = listener?.hosts ? listener.hosts.join(', ') : 'disabled'
          const port = listener?.port || 'N/A'
          const mode = state?.mode || config?.mode || 'auto'
          const reason = state?.modeReason || 'active'
          const dataSaver = (state?.dataSaver ?? config?.dataSaver) ? 'enabled' : 'disabled'
          const pinStatus = (state?.lanPin || state?.lanPinValue) ? 'protected' : 'open'
          return {
            kind: 'success',
            text: [
              '=== LAN Mode Status ===',
              `Mode: ${mode} (${reason})`,
              `Listener: ${scheme}://${hosts}:${port}`,
              `Data Saver: ${dataSaver}`,
              `Access: ${pinStatus}`,
            ].join('\n'),
          }
        }
        case 'qr': {
          const listener = state?.listener
          const host = listener?.hosts?.[0] || '127.0.0.1'
          const port = listener?.port || 3088
          const scheme = listener?.scheme || 'http'
          const url = `${scheme}://${host}:${port}/`
          try {
            const qrText = generateAsciiQR(url)
            return {
              kind: 'success',
              text: `Pairing URL: ${url}\n\n${qrText}`,
            }
          } catch (err) {
            return { kind: 'error', text: `Failed to generate QR: ${err.message}` }
          }
        }
        case 'pin': {
          const pinActive = Boolean(state?.lanPin || state?.lanPinValue || config?.lanPin || config?.lanPinRef)
          const unlocked = state?.unlockPrivileged !== false
          return {
            kind: 'success',
            text: [
              '=== LAN Mode PIN Protection ===',
              `PIN Required: ${pinActive ? 'yes' : 'no'}`,
              `Privileged Calls: ${unlocked ? 'unlocked' : 'locked'}`,
            ].join('\n'),
          }
        }
        default:
          return {
            kind: 'error',
            text: `Unknown /lan command: "${verb}". Use /lan status, /lan qr, or /lan pin.`,
          }
      }
    },
  })
}
