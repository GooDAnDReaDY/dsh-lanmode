// IP bans checked before login and session lookup.

import fs from 'node:fs'
import path from 'node:path'
import { isLoopbackAddress } from './access.js'

export const SELF_LOCK = 'SELF_LOCK'

export function normalizeIp(ip) {
  const raw = String(ip || '').trim()
  if (raw.startsWith('::ffff:')) return raw.slice('::ffff:'.length)
  return raw
}

export function banRefusal(ip, actorIp) {
  const target = normalizeIp(ip)
  if (!target) return 'MISSING'
  if (isLoopbackAddress(ip) || isLoopbackAddress(target)) return 'LOOPBACK'
  if (normalizeIp(actorIp) && normalizeIp(actorIp) === target) return SELF_LOCK
  return ''
}

export class BanList {
  constructor(entries = [], corrupted = false) {
    this.ips = new Set()
    this.corrupted = Boolean(corrupted)
    this.persistenceDegraded = false
    for (const item of entries || []) {
      const ip = normalizeIp(typeof item === 'string' ? item : item && item.ip)
      if (ip) this.ips.add(ip)
    }
  }

  has(ip) {
    if (this.corrupted && !isLoopbackAddress(ip)) return true
    return this.ips.has(normalizeIp(ip))
  }

  ban(ip, actorIp) {
    const reason = banRefusal(ip, actorIp)
    if (reason) {
      const err = new Error(reason)
      err.code = reason
      throw err
    }
    this.ips.add(normalizeIp(ip))
    return true
  }

  toJSON() {
    return [...this.ips]
  }
}

export function rejectBanned(res, list, ip) {
  if (!list || typeof list.has !== 'function' || !list.has(ip)) return false
  res.writeHead(403, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end('Forbidden')
  return true
}

export function readBanFile(filePath, fsImpl = fs, log = null) {
  let hasMainFile = false
  const bakPath = `${filePath}.bak`
  let hasBakFile = false
  try {
    hasBakFile = Boolean(fsImpl.existsSync(bakPath))
  } catch (checkErr) {
    if (log && typeof log.warn === 'function') {
      log.warn(`[dsh-lanmode] Failed to check ban backup existence (${bakPath}): ${checkErr?.code || checkErr?.message || checkErr}`)
    }
  }

  try {
    if (fsImpl.existsSync(filePath)) {
      hasMainFile = true
      const content = fsImpl.readFileSync(filePath, 'utf8')
      const data = JSON.parse(content)
      if (!Array.isArray(data)) throw new Error('Malformed ban data: expected an array')
      const list = new BanList(data)
      try {
        const bakTmp = `${filePath}.bak.tmp.${process.pid}.${Date.now()}`
        fsImpl.writeFileSync(bakTmp, content, 'utf8')
        fsImpl.renameSync(bakTmp, bakPath)
      } catch (bakErr) {
        list.persistenceDegraded = true
        if (log && typeof log.warn === 'function') {
          log.warn(`[dsh-lanmode] Failed to write ban backup (${bakPath}): ${bakErr?.code || bakErr?.message || bakErr}`)
        }
      }
      return list
    }
  } catch (err) {
    if (log && typeof log.error === 'function') {
      log.error(`Failed to load ban file: ${err?.message || err}`)
    } else {
      process.stderr.write(`[dsh-lanmode] Failed to load ban file: ${err?.message || err}\n`)
    }
  }

  if (hasBakFile || fsImpl.existsSync(bakPath)) {
    try {
      const bakRaw = fsImpl.readFileSync(bakPath, 'utf8')
      const bakData = JSON.parse(bakRaw)
      if (!Array.isArray(bakData)) throw new Error('Malformed ban backup: expected an array')
      return new BanList(bakData)
    } catch (bakErr) {
      if (log && typeof log.error === 'function') {
        log.error(`Failed to load ban backup: ${bakErr?.message || bakErr}`)
      } else {
        process.stderr.write(`[dsh-lanmode] Failed to load ban backup: ${bakErr?.message || bakErr}\n`)
      }
      return new BanList([], true)
    }
  }

  if (hasMainFile) {
    return new BanList([], true)
  }

  return new BanList()
}

export function writeBanFile(filePath, list, fsImpl = fs, log = null) {
  if (list && list.corrupted) {
    return false
  }
  if (!filePath) {
    if (list) list.persistenceDegraded = true
    return false
  }
  try {
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true })
    const body = JSON.stringify(list && typeof list.toJSON === 'function' ? list.toJSON() : [])
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
    fsImpl.writeFileSync(tmpPath, body, 'utf8')
    fsImpl.renameSync(tmpPath, filePath)
    try {
      const bakTmp = `${filePath}.bak.tmp.${process.pid}.${Date.now()}`
      fsImpl.writeFileSync(bakTmp, body, 'utf8')
      fsImpl.renameSync(bakTmp, `${filePath}.bak`)
    } catch (bakErr) {
      if (list) list.persistenceDegraded = true
      if (log && typeof log.warn === 'function') {
        log.warn(`[dsh-lanmode] Failed to update ban backup (${filePath}.bak): ${bakErr?.code || bakErr?.message || bakErr}`)
      }
    }
    return true
  } catch (err) {
    if (list) list.persistenceDegraded = true
    if (log && typeof log.warn === 'function') {
      log.warn(`[dsh-lanmode] Failed to write ban file (${filePath}): ${err?.code || err?.message || err}`)
    }
    return false
  }
}
