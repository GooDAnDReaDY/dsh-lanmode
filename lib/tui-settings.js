import { noteSuppressed } from './best-effort.js'
// TUI settings section for terminal settings menu (#487).

export function buildLanTuiSection(deps) {
  return {
    id: 'lanmode',
    title: 'LAN Mode',
    fields: [
      {
        path: ['lanPin'],
        group: 'security',
        kind: 'text',
        label: 'LAN PIN Code',
        hint: 'Optional PIN for guest devices on local network',
        format: (val) => val ? '••••••' : '',
        parse: (t) => t.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: t.trim() },
      },
      {
        path: ['preferredSubnet'],
        group: 'network',
        kind: 'text',
        label: 'Preferred Subnet',
        hint: 'CIDR prefix (e.g. 192.168.1.0/24)',
        format: (val) => String(val || ''),
        parse: (t) => t.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: t.trim() },
      },
      {
        path: ['dataSaver'],
        group: 'network',
        kind: 'boolean',
        label: 'Data Saver (Compression)',
        format: (val) => String(Boolean(val)),
        parse: (t) => ({ kind: 'set', value: t.trim() === 'true' }),
      },
      {
        path: ['allowLoopbackOnly'],
        group: 'security',
        kind: 'boolean',
        label: 'Allow Loopback Only',
        format: (val) => String(Boolean(val)),
        parse: (t) => ({ kind: 'set', value: t.trim() === 'true' }),
      },
      {
        path: ['autoUpdateMode'],
        group: 'updates',
        kind: 'select',
        label: 'Auto Update Mode',
        options: [
          { value: 'auto', label: 'Automatic (immediate)' },
          { value: 'notify', label: 'Notify only' },
          { value: 'off', label: 'Disabled' },
        ],
        format: (val) => String(val || 'notify'),
        parse: (t) => ({ kind: 'set', value: ['auto', 'notify', 'off'].includes(t.trim()) ? t.trim() : 'notify' }),
      },
    ],
  }
}

export function applyLanTuiSettings(ctx, deps) {
  const service = ctx.tuiSettingsSections || ctx.get?.('tuiSettingsSections')
  if (!service || typeof service.register !== 'function') return undefined

  let remove = undefined
  try {
    remove = service.register(buildLanTuiSection(deps))
  } catch (err) {
    /* bestEffort registration */ noteSuppressed('tui-settings', err);
    return undefined
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { remove?.() } catch (err) { noteSuppressed('tui-settings', err) }
    }, 'dsh-lanmode: tui settings section')
  }

  return () => {
    try { remove?.() } catch (err) { noteSuppressed('tui-settings', err) }
  }
}
