import http from 'node:http'
import { safeDestroy } from '../bridge-utils.js'

export function createUpstreamAgents() {
  const upstreamAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 100,
    maxFreeSockets: 20,
    keepAliveMsecs: 1000,
  })
  upstreamAgent.on('free', (socket) => {
    if (socket._lanmodeIdleTimer) clearTimeout(socket._lanmodeIdleTimer)
    socket._lanmodeIdleTimer = setTimeout(() => {
      safeDestroy(socket)
    }, 4000)
    socket._lanmodeIdleTimer.unref?.()
    if (!socket._lanmodeCloseBound) {
      socket._lanmodeCloseBound = true
      socket.once('close', () => {
        if (socket._lanmodeIdleTimer) {
          clearTimeout(socket._lanmodeIdleTimer)
          socket._lanmodeIdleTimer = null
        }
      })
    }
  })
  // Dedicated unpooled agent for long-lived streaming (SSE, event-stream, token stream)
  const upstreamStreamAgent = new http.Agent({
    keepAlive: false,
    maxSockets: Infinity,
  })
  return { upstreamAgent, upstreamStreamAgent }
}

export function setupSocketKeepAlive(socket) {
  if (socket && typeof socket.setKeepAlive === 'function') {
    socket.setKeepAlive(true, 25000)
  }
}
