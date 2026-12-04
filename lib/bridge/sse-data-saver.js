import zlib from 'node:zlib'
import { applyDataSaverSse } from '../data-saver.js'
import { isLocalLanClient } from '../network-interfaces.js'
import { clientIp, filterH2Headers } from '../bridge-utils.js'

export function transformBridgeResponse(req, res, answer, options, ctx) {
  const { isH2, prepareClientHeaders, getTrustedProxyCidrs } = ctx
  const acceptEncoding = req.headers['accept-encoding'] || ''
  const contentType = String(answer.headers['content-type'] || '')
  const acceptHeader = String(req.headers['accept'] || '')
  const isSse = contentType.includes('text/event-stream')
    || acceptHeader.includes('text/event-stream')
    || answer.headers['x-accel-buffering'] === 'no'
  const isCompressible = !isSse && /json|text|javascript|xml|html/i.test(contentType)
  const alreadyCompressed = Boolean(answer.headers['content-encoding'])
  const contentLength = Number(answer.headers['content-length'] || 0)
  const isTooSmall = contentLength > 0 && contentLength < 1024

  const shouldCompress = !alreadyCompressed && !isTooSmall && isCompressible
    && (acceptEncoding.includes('br') || acceptEncoding.includes('gzip'))
    && (!options.adaptiveCompression || !isLocalLanClient(clientIp(req, getTrustedProxyCidrs())))

  if (shouldCompress) {
    const outHeaders = { ...answer.headers }
    delete outHeaders['content-length']
    let stream
    if (acceptEncoding.includes('br') && zlib.createBrotliCompress) {
      outHeaders['content-encoding'] = 'br'
      stream = zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
    } else {
      outHeaders['content-encoding'] = 'gzip'
      stream = zlib.createGzip({ level: 6 })
    }
    ctx.setCurrentStream(stream)
    stream.on('error', () => { if (!res.writableEnded) res.end() })
    res.writeHead(answer.statusCode || 502, isH2 ? filterH2Headers(prepareClientHeaders(outHeaders, req)) : prepareClientHeaders(outHeaders, req))
    answer.pipe(stream).pipe(res)
    return true
  }

  if (isSse && applyDataSaverSse(req, res, answer, { ...options, prepareHeaders: isH2 ? ((h) => filterH2Headers(prepareClientHeaders(h, req))) : ((h) => prepareClientHeaders(h, req)) }, isH2)) {
    return true
  }

  res.writeHead(answer.statusCode || 502, isH2 ? filterH2Headers(prepareClientHeaders(answer.headers, req)) : prepareClientHeaders(answer.headers, req))
  answer.pipe(res)
  return true
}
