import { noteSuppressed } from './best-effort.js'

export function sanitizeToken(text, token) {
  if (!token || typeof text !== 'string') return text
  return text.split(token).join('[REDACTED]')
}

// Cloudflare Tunnels driver for remote WAN access.

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { isTrustedProxy, DEFAULT_TRUSTED_PROXY_CIDRS } from './bridge-utils.js'

const QUICK_URL_REGEX = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/
const NAMED_READY_REGEX = /Registered tunnel connection|Connection [a-f0-9-]+ registered|Updated to new configuration/i

export class CloudflareTunnel extends EventEmitter {
  constructor(options = {}) {
    super()
    this.port = options.port || 3088
    this.token = options.token || ''
    this.mode = options.mode || 'quick' // 'quick' | 'named'
    this.hostname = options.hostname || null
    this.scheme = options.scheme || 'http' // 'http' | 'https'
    this.originServerName = options.originServerName || null
    this.caPool = options.caPool || null
    this.proc = null
    this.publicUrl = null
    this.status = 'stopped' // 'stopped' | 'starting' | 'active' | 'error'
    this.lastError = null
    this.log = options.log || (() => {})
    this._startTimeout = null
    this._rejectStart = null
    this._stopping = false

    // #372 Register safe default error listener so emit('error') never throws unhandled
    this.on('error', (err) => {
      if (typeof this.log === 'function') {
        this.log('[tunnel] Handled error event: ' + (err?.message || err))
      }
    })
  }

  /** Build cloudflared command line arguments. */
  buildArgs(opts = {}) {
    const mode = opts.mode || this.mode
    // Issue #477: In named mode, token is passed via TUNNEL_TOKEN env, never in argv
    if (mode === 'named') {
      return ['tunnel', 'run']
    }
    const scheme = (opts.scheme || this.scheme) === 'https' ? 'https' : 'http'
    const port = opts.port || this.port
    const args = ['tunnel', '--url', `${scheme}://127.0.0.1:${port}`]
    if (scheme === 'https') {
      // #373 Support HTTPS origin: pass origin-server-name and ca-pool for TLS verification
      const serverName = opts.originServerName || this.originServerName || 'dsh.local'
      args.push('--origin-server-name', serverName)
      const caPool = opts.caPool !== undefined ? opts.caPool : this.caPool
      if (caPool) {
        args.push('--origin-ca-pool', caPool)
      }
    }
    return args
  }

  /** Start Cloudflare tunnel. */
  start(opts = {}) {
    const port = opts.port || this.port
    const token = opts.token !== undefined ? opts.token : this.token
    const mode = opts.mode || this.mode
    const hostname = opts.hostname !== undefined ? opts.hostname : this.hostname
    const scheme = opts.scheme || this.scheme
    const originServerName = opts.originServerName !== undefined ? opts.originServerName : this.originServerName
    const caPool = opts.caPool !== undefined ? opts.caPool : this.caPool

    const unchanged = (
      this.status === 'active' &&
      this.publicUrl &&
      this.port === port &&
      this.token === token &&
      this.mode === mode &&
      this.hostname === hostname &&
      this.scheme === scheme &&
      this.originServerName === originServerName &&
      this.caPool === caPool
    )
    if (unchanged) {
      return Promise.resolve(this.publicUrl)
    }

    this.port = port
    this.token = token
    this.mode = mode
    this.hostname = hostname
    this.scheme = scheme
    this.originServerName = originServerName
    this.caPool = caPool

    this.stop()
    this._stopping = false
    this.status = 'starting'
    this.lastError = null

    return new Promise((resolve, reject) => {
      let resolved = false
      const finishReject = (err) => {
        if (!resolved) {
          resolved = true
          if (this._startTimeout) {
            clearTimeout(this._startTimeout)
            this._startTimeout = null
          }
          this._rejectStart = null
          reject(err)
        }
      }
      const finishResolve = (val) => {
        if (!resolved) {
          resolved = true
          if (this._startTimeout) {
            clearTimeout(this._startTimeout)
            this._startTimeout = null
          }
          this._rejectStart = null
          resolve(val)
        }
      }
      this._rejectStart = finishReject

      const timeout = setTimeout(() => {
        if (this.proc === currentProc) {
          this.status = 'error'
          this.lastError = 'Timeout obtaining Cloudflare public address'
          finishReject(new Error(this.lastError))
        }
      }, 30000)
      this._startTimeout = timeout

      const args = this.buildArgs(opts)

      const env = { ...process.env }
      if (mode === 'named' && token) {
        env.TUNNEL_TOKEN = token
      }
      const spawnFn = opts.spawnFn || this.spawnFn || spawn
      let currentProc = null
      try {
        currentProc = spawnFn('cloudflared', args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        })
        this.proc = currentProc
      } catch (err) {
        this.status = 'error'
        this.lastError = 'Failed to launch cloudflared: ' + sanitizeToken(err?.message || err, token)
        return finishReject(new Error(this.lastError))
      }

      const onOutput = (chunk) => {
        // #343 Stale process output must not overwrite new tunnel state
        if (this.proc !== currentProc) return
        const text = chunk.toString('utf8')
        // #47 Parse published public URL or detect named tunnel connection readiness
        if (this.mode === 'named') {
          if (NAMED_READY_REGEX.test(text) && !this.publicUrl) {
            const rawHost = this.hostname || ''
            this.publicUrl = rawHost
              ? (rawHost.startsWith('http://') || rawHost.startsWith('https://') ? rawHost : `https://${rawHost}`)
              : 'named-tunnel'
            this.status = 'active'
            this.log(`Cloudflare named tunnel active: ${this.publicUrl}`)
            this.emit('active', this.publicUrl)
            finishResolve(this.publicUrl)
          }
        } else {
          const match = text.match(QUICK_URL_REGEX)
          if (match && !this.publicUrl) {
            this.publicUrl = match[0]
            this.status = 'active'
            this.log(`Cloudflare WAN tunnel active: ${this.publicUrl}`)
            this.emit('active', this.publicUrl)
            finishResolve(this.publicUrl)
          }
        }
      }

      currentProc.stdout?.on('data', onOutput)
      currentProc.stderr?.on('data', onOutput)

      // #372 Handle child spawn error safely
      currentProc.on('error', (err) => {
        if (this.proc === currentProc) {
          this.status = 'error'
          this.lastError = sanitizeToken(err?.message || String(err), token)
        }
        this.emit('error', err)
        finishReject(err)
      })

      // #343 Isolate exit handler to current process instance
      currentProc.on('exit', (code) => {
        const isCurrent = (this.proc === currentProc)
        if (isCurrent) {
          this.status = 'stopped'
          this.publicUrl = null
          this.proc = null
        }
        this.emit('stopped', code)
        const msg = this._stopping ? 'Tunnel stopped' : `cloudflared exited with code ${code}`
        finishReject(new Error(msg))
      })
    })
  }

  /** Stop Cloudflare tunnel. */
  stop() {
    this._stopping = true
    if (this._startTimeout) {
      clearTimeout(this._startTimeout)
      this._startTimeout = null
    }
    if (typeof this._rejectStart === 'function') {
      const rejectPending = this._rejectStart
      this._rejectStart = null
      rejectPending(new Error('Tunnel stopped'))
    }
    if (this.proc) {
      const procToKill = this.proc
      this.proc = null
      let exited = false
      if (typeof procToKill.once === 'function') {
        procToKill.once('exit', () => { exited = true })
      }
      const canKill = procToKill._handle ? (typeof procToKill.pid === 'number' && procToKill.pid > 0) : true
      if (canKill) {
        try {
          procToKill.kill('SIGTERM')
        } catch (err) {
          if (err && err.code !== 'ESRCH' && typeof this.log === 'function') {
            this.log('[tunnel] process kill error: ' + (err.message || err))
          }
        }
        const escalateTimer = setTimeout(() => {
          try {
            const hasExited = exited || (procToKill.exitCode !== null && procToKill.exitCode !== undefined) || (procToKill.signalCode !== null && procToKill.signalCode !== undefined)
            if (!hasExited && (procToKill._handle ? procToKill.pid > 0 : true)) {
              procToKill.kill('SIGKILL')
            }
          } catch (err) { noteSuppressed('tunnel.escalate-kill', err) }
        }, 3000)
        if (escalateTimer.unref) escalateTimer.unref()
      }
    }
    this.status = 'stopped'
    this.publicUrl = null
  }

  getState() {
    return {
      status: this.status,
      publicUrl: this.publicUrl,
      mode: this.mode,
      hostname: this.hostname,
      scheme: this.scheme,
      originServerName: this.originServerName,
      caPool: this.caPool,
      lastError: this.lastError,
      active: this.status === 'active',
    }
  }
}

/** Check if request originated from Cloudflare tunnel (#50). */
export function isCloudflareRequest(headers, remoteAddress, trustedProxyCidrs = DEFAULT_TRUSTED_PROXY_CIDRS) {
  if (!headers) return false
  const hasHeaders = Boolean(headers['cf-ray'] || headers['cf-connecting-ip'] || headers['cf-visitor'])
  if (!hasHeaders) return false
  if (remoteAddress === undefined || remoteAddress === null || remoteAddress === '') return true
  return isTrustedProxy(remoteAddress, trustedProxyCidrs)
}
