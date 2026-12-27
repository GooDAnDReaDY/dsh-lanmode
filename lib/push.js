import { noteSuppressed } from './best-effort.js'
const noop = () => { /* push listener is optional */ }

export function formatProgressBar(current, total, width = 8) {
  if (typeof total !== 'number' || total <= 0) return ''
  const ratio = Math.max(0, Math.min(1, (Number(current) || 0) / total))
  const filled = Math.round(ratio * width)
  const empty = Math.max(0, width - filled)
  const pct = Math.round(ratio * 100)
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}] ${pct}%`
}

export function formatProgressWidget(opts = {}) {
  const { current = 0, total = 0, stepName = '', elapsedMs } = opts
  const bar = formatProgressBar(current, total)
  const parts = []
  if (bar) parts.push(bar)
  if (stepName) parts.push(stepName)
  if (typeof elapsedMs === 'number' && elapsedMs > 0) {
    const s = Math.round(elapsedMs / 1000)
    parts.push(`(${s}s)`)
  }
  return parts.join(' · ') || 'In progress...'
}

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const VAPID_PUBLIC_ENV = 'DSH_LANMODE_VAPID_PUBLIC_KEY'
export const VAPID_PRIVATE_ENV = 'DSH_LANMODE_VAPID_PRIVATE_KEY'

export function generateVapidKeys() {
  const e = crypto.createECDH('prime256v1')
  e.generateKeys()
  let priv = e.getPrivateKey()
  if (priv.length < 32) {
    priv = Buffer.concat([Buffer.alloc(32 - priv.length), priv])
  }
  return { publicKey: e.getPublicKey('base64url'), privateKey: priv.toString('base64url') }
}

export function resolveVapidKeys(opts = {}) {
  const ep = process.env[VAPID_PUBLIC_ENV], ev = process.env[VAPID_PRIVATE_ENV]
  if (ep && ev) return { publicKey: ep.trim(), privateKey: ev.trim() }
  const fp = opts.filePath || path.join(os.homedir(), '.dsh', 'dsh-lanmode-vapid.json')
  try {
    if (fs.existsSync(fp)) {
      const p = JSON.parse(fs.readFileSync(fp, 'utf8'))
      if (p?.publicKey && p?.privateKey) return { publicKey: p.publicKey, privateKey: p.privateKey }
    }
  } catch (err) {
    noteSuppressed('push.vapid-key-read', err)
  }
  const k = generateVapidKeys()
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(k, null, 2), { mode: 0o600, encoding: 'utf8' })
    fs.renameSync(tmp, fp)
  } catch (err) {
    noteSuppressed('push.vapid-key-write', err)
  }
  return k
}

export function signVapidToken(aud, keys, sub = 'mailto:admin@localhost') {
  const exp = Math.floor(Date.now() / 1000) + 43200
  const u = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.' + Buffer.from(JSON.stringify({ aud, exp, sub })).toString('base64url')
  const raw = Buffer.from(keys.publicKey, 'base64url')
  const pk = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  })
  const s = crypto.createSign('SHA256')
  s.update(u)
  return `${u}.${s.sign({ key: pk, dsaEncoding: 'ieee-p1363' }, 'base64url')}`
}

export function encryptWebPushPayload(clientPub, clientAuth, text) {
  const cPub = Buffer.from(clientPub, 'base64url'), cAuth = Buffer.from(clientAuth, 'base64url')
  const sEcdh = crypto.createECDH('prime256v1')
  sEcdh.generateKeys()
  const sPub = sEcdh.getPublicKey()
  const sec = sEcdh.computeSecret(cPub)
  const info = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), cPub, sPub])
  const ikm = crypto.hkdfSync('sha256', sec, cAuth, info, 32)
  const salt = crypto.randomBytes(16)
  const cek = crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  const nonce = crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce)
  const ct = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([2])])), cipher.final()])
  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(4096, 0)
  return Buffer.concat([salt, rs, Buffer.from([sPub.length]), sPub, ct, cipher.getAuthTag()])
}

export async function sendWebPush(sub, payload, keys, opts = {}) {
  const url = new URL(sub.endpoint)
  const token = signVapidToken(`${url.protocol}//${url.host}`, keys, opts.subject)
  let body = null
  const headers = { TTL: String(opts.ttl || 60), Urgency: opts.urgency || 'high', Authorization: `vapid t=${token}, k=${keys.publicKey}` }
  if (payload && sub.keys?.p256dh && sub.keys?.auth) {
    body = encryptWebPushPayload(sub.keys.p256dh, sub.keys.auth, typeof payload === 'string' ? payload : JSON.stringify(payload))
    headers['Content-Type'] = 'application/octet-stream'
    headers['Content-Encoding'] = 'aes128gcm'
  } else {
    headers['Content-Length'] = '0'
  }
  const res = await fetch(sub.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(opts.timeout || 8000) })
  return { ok: res.ok, status: res.status, statusText: res.statusText, expired: res.status === 404 || res.status === 410 }
}

export class WebPushManager {
  constructor(opts = {}) {
    this.deviceRegistry = opts.deviceRegistry
    this.dshHome = opts.dshHome || os.homedir()
    this.log = opts.log
    this.vapidKeys = null
    this.vapidPath = path.join(this.dshHome, 'dsh-lanmode-vapid.json')
    this.actionablePush = Boolean(opts.actionablePush)
    this.liveProgressWidget = Boolean(opts.liveProgressWidget)
    this.pendingApprovals = new Map()
    this.lastProgressDispatch = 0
    this.turnStartedAt = 0
  }
  resolveApproval(id, action) {
    if (!id) return { ok: false, error: 'missing_id' }
    const pending = this.pendingApprovals.get(id)
    const approved = action === 'approve'
    if (pending) {
      this.pendingApprovals.delete(id)
      if (typeof pending.resolve === 'function') {
        try { pending.resolve(approved) } catch (err) {
          noteSuppressed('push.approval-resolve', err)
        }
      }
      return { ok: true, id, action, approved, resolved: true }
    }
    return { ok: true, id, action, approved, resolved: false, note: 'dispatched' }
  }
  getVapidKeys() {
    if (!this.vapidKeys) this.vapidKeys = resolveVapidKeys({ filePath: this.vapidPath, log: this.log })
    return this.vapidKeys
  }
  getPublicKey() {
    return this.getVapidKeys().publicKey
  }
  async broadcastNotification(notif) {
    if (!this.deviceRegistry) return { sent: 0, failed: 0 }
    const subs = this.deviceRegistry.getPushSubscriptions()
    if (!subs?.length) return { sent: 0, failed: 0 }
    const keys = this.getVapidKeys()
    let sent = 0, failed = 0
    for (const sub of subs) {
      try {
        const res = await sendWebPush(sub, notif, keys)
        if (res.ok) sent++
        else {
          failed++
          if (res.expired) this.deviceRegistry.removePushSubscription(sub.endpoint)
        }
      } catch {
        failed++
      }
    }
    return { sent, failed }
  }
  async dispatchLiveProgress(event = {}) {
    if (!this.liveProgressWidget) return { skipped: true }
    const now = Date.now()
    if (event.close || event.completed) {
      this.turnStartedAt = 0
      this.lastProgressDispatch = 0
      return this.broadcastNotification({
        title: 'DeepSeek Harness',
        body: event.text || event.stepName || 'Agent turn completed',
        tag: 'dsh-active-progress',
        silent: true,
        renotify: false,
        data: { url: '/', type: 'progress', completed: true, close: Boolean(event.close) },
      })
    }

    if (!this.turnStartedAt) this.turnStartedAt = now
    const throttleMs = event.throttleMs || 5000
    if (now - this.lastProgressDispatch < throttleMs) {
      return { throttled: true }
    }
    this.lastProgressDispatch = now

    const elapsedMs = now - this.turnStartedAt
    const body = formatProgressWidget({
      current: event.current,
      total: event.total,
      stepName: event.stepName || event.name || event.toolName || event.text || 'Running step...',
      elapsedMs,
    })

    return this.broadcastNotification({
      title: 'DeepSeek Harness',
      body,
      tag: 'dsh-active-progress',
      silent: true,
      renotify: false,
      data: {
        url: '/',
        type: 'progress',
        stepName: event.stepName || event.name || event.toolName,
        current: event.current,
        total: event.total,
      },
    })
  }

}

export function initPushManager(ctx, opts = {}) {
  const manager = new WebPushManager(opts)
  if (ctx?.on) {
    ctx.on('turn/start', () => {
      manager.dispatchLiveProgress({ current: 0, total: 100, stepName: 'Starting agent turn...' }).catch(noop)
    })
    ctx.on('turn/progress', (p) => {
      manager.dispatchLiveProgress(p || {}).catch(noop)
    })
    ctx.on('step/start', (s) => {
      manager.dispatchLiveProgress({
        stepName: s?.name || s?.toolName || (s?.stepIndex ? `Step ${s.stepIndex}` : 'Executing step'),
        current: s?.current ?? s?.stepIndex,
        total: s?.total ?? s?.totalSteps,
      }).catch(noop)
    })
    ctx.on('turn/abort', () => {
      manager.dispatchLiveProgress({ completed: true, close: true }).catch(noop)
    })
    ctx.on('turn/end', () => {
      manager.dispatchLiveProgress({ completed: true, close: true }).catch(noop)
      return manager.broadcastNotification({ title: 'DeepSeek Harness', body: 'Agent completed response', tag: 'dsh-turn-end', data: { url: '/' } }).catch(noop)
    })
    ctx.on('approval/asked', (e) => {
      const approvalId = e?.id || crypto.randomUUID()
      if (manager.actionablePush) {
        manager.pendingApprovals.set(approvalId, {
          id: approvalId,
          toolName: e?.toolName,
          resolve: e?.resolve,
          createdAt: Date.now(),
        })
        if (manager.pendingApprovals.size > 50) {
          const now = Date.now()
          for (const [k, v] of manager.pendingApprovals.entries()) {
            if (now - v.createdAt > 15 * 60 * 1000) manager.pendingApprovals.delete(k)
          }
        }
      }
      const actions = manager.actionablePush ? [
        { action: 'approve', title: 'Approve' },
        { action: 'reject', title: 'Reject' },
      ] : undefined
      return manager.broadcastNotification({
        title: 'DeepSeek Harness',
        body: (e?.toolName ? `Tool: ${e.toolName}` : 'Confirmation required'),
        tag: 'dsh-approval',
        data: { url: '/', type: 'approval', approvalId, toolName: e?.toolName },
        actions,
      }).catch(noop)
    })
  }
  return manager
}