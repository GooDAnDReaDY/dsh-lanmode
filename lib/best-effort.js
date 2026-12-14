export function noteSuppressed(label, err, logger) {
  const out = logger && typeof logger.debug === 'function' ? logger : (typeof console !== 'undefined' ? console : null)
  if (!out || typeof out.debug !== 'function') return
  out.debug('[dsh-lanmode] suppressed (' + label + '):', (err && err.message) || err)
}
