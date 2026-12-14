// Service Worker script for reopen and push notifications.

export const REOPEN_SW = `
function noteSuppressed(l,e){if(typeof console==='undefined'||typeof console.debug!=='function')return;console.debug('[dsh-lanmode] suppressed ('+l+'):',(e&&e.message)||e)}
self.addEventListener('message', function (event) {
  var data = event.data || {}
  if (data.type === 'dsh-lanmode-wan-url' && data.url) {
    event.waitUntil(caches.open('dsh-lanmode-reopen').then(function (c) {
      return c.put('/dsh-lanmode/wan-url', new Response(String(data.url)))
    }))
    return
  }
  if (data.type !== 'dsh-lanmode-token' || !data.token) return
  event.waitUntil(caches.open('dsh-lanmode-reopen').then(function (cache) {
    return cache.put('/dsh-lanmode/reopen-token', new Response(String(data.token)))
  }))
})
self.addEventListener('fetch', function (event) {
  var url = new URL(event.request.url)
  if (event.request.mode !== 'navigate' || url.pathname !== '/' || url.searchParams.get('token')) return
  event.respondWith(caches.open('dsh-lanmode-reopen').then(function (cache) {
    return cache.match('/dsh-lanmode/reopen-token').then(function (saved) {
      if (!saved) return fetch(event.request)
      return saved.text().then(function (token) {
        if (!token) return fetch(event.request)
        url.searchParams.set('token', token)
        return Response.redirect(url.toString(), 302)
      })
    })
  }))
})
self.addEventListener('push', function (event) {
  var data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch (_) {
    try { data = { body: event.data ? event.data.text() : '' } } catch (__) { data = { body: '' } }
  }
  var notifData = data.data || { url: '/' }
  if (data.tag === 'dsh-active-progress' && (notifData.close || notifData.completed)) {
    event.waitUntil(
      self.registration.getNotifications({ tag: 'dsh-active-progress' }).then(function (notifs) {
        for (var i = 0; i < notifs.length; i++) {
          try { notifs[i].close() } catch (_) { /* best-effort notification cleanup */ }
        }
      })
    )
    return
  }
  var title = data.title || 'DeepSeek Harness'
  var options = {
    body: data.body || 'Task completed or action required',
    icon: data.icon || '/favicon.ico',
    badge: data.badge || '/favicon.ico',
    tag: data.tag || 'dsh-lanmode-push',
    data: notifData,
    vibrate: data.vibrate || [50, 100, 50],
  }
  if (data.renotify !== undefined) options.renotify = Boolean(data.renotify)
  if (data.silent !== undefined) {
    options.silent = Boolean(data.silent)
    if (options.silent) delete options.vibrate
  }
  if (Array.isArray(data.actions) && data.actions.length) {
    options.actions = data.actions
  }
  event.waitUntil(self.registration.showNotification(title, options))
})
self.addEventListener('notificationclick', function (event) {
  event.notification.close()
  var notifData = event.notification.data || {}
  var action = event.action
  if (action === 'approve' || action === 'reject') {
    var approvalId = notifData.approvalId || notifData.id
    if (approvalId) {
      event.waitUntil(
        fetch('/dsh-lanmode/api/push/approval/respond', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: approvalId, action: action }),
        }).catch(function (err) { noteSuppressed('reopen-sw.respond', err) })
      )
      return
    }
  }
  var targetUrl = notifData.url || '/'
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
      for (var i = 0; i < clientList.length; i++) {
        var client = clientList[i]
        if (client.url && 'focus' in client) return client.focus()
      }
      if (clients.openWindow) return clients.openWindow(targetUrl)
    })
  )
})
`
