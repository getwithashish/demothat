import http from 'node:http'

export interface ParsedMjpegFrame {
  bytes: Buffer
  width: number
  height: number
  receivedAtMs: number
  contentType: string
}

export interface MjpegCaptureResult {
  statusCode: number
  headers: http.IncomingHttpHeaders
  frames: ParsedMjpegFrame[]
  totalBytes: number
  elapsedMs: number
  estimatedFps: number
  aborted: boolean
}

export interface ReadMjpegOptions {
  maxFrames?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface LoopbackAuthCheckResult {
  statusCode: number
  headers: http.IncomingHttpHeaders
}

export function extractBoundary(contentTypeHeader: string | string[] | undefined): string {
  const raw = Array.isArray(contentTypeHeader) ? contentTypeHeader.join('; ') : (contentTypeHeader ?? '')
  const match = raw.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i)
  const boundary = match?.[1] ?? match?.[2] ?? ''
  if (!boundary) {
    throw new Error(`Missing multipart boundary in Content-Type: "${raw}"`)
  }
  return boundary.startsWith('--') ? boundary : `--${boundary}`
}

export function parseJpegDimensions(jpeg: Buffer): { width: number; height: number } {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error('Invalid JPEG frame: missing SOI (0xFFD8) marker')
  }
  if (jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) {
    throw new Error('Invalid JPEG frame: missing EOI (0xFFD9) marker')
  }

  let offset = 2
  while (offset + 3 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset += 1
      continue
    }
    while (offset < jpeg.length && jpeg[offset] === 0xff) {
      offset += 1
    }
    if (offset >= jpeg.length) break
    const marker = jpeg[offset]
    offset += 1

    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      continue
    }
    if (offset + 1 >= jpeg.length) break
    const segmentLength = jpeg.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > jpeg.length) {
      break
    }

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 6 < jpeg.length) {
        const height = jpeg.readUInt16BE(offset + 3)
        const width = jpeg.readUInt16BE(offset + 5)
        return { width, height }
      }
    }

    offset += segmentLength
  }

  throw new Error('Invalid JPEG frame: SOF0/SOF2 dimensions marker not found')
}

function parsePartHeaders(headerBlock: string): { contentType: string; contentLength: number | null } {
  let contentType = 'image/jpeg'
  let contentLength: number | null = null
  for (const line of headerBlock.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (key === 'content-type') {
      contentType = value
    } else if (key === 'content-length') {
      const parsed = Number.parseInt(value, 10)
      if (Number.isFinite(parsed) && parsed >= 0) {
        contentLength = parsed
      }
    }
  }
  return { contentType, contentLength }
}

export async function checkLoopbackAuth(url: string, timeoutMs = 3000): Promise<LoopbackAuthCheckResult> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const result: LoopbackAuthCheckResult = {
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
      }
      res.destroy()
      req.destroy()
      resolve(result)
    })

    const timer = setTimeout(() => {
      req.destroy(new Error(`Loopback auth check timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    req.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    req.on('close', () => clearTimeout(timer))
  })
}

export async function readMjpegFrames(url: string, options: ReadMjpegOptions = {}): Promise<MjpegCaptureResult> {
  const maxFrames = options.maxFrames ?? 5
  const timeoutMs = options.timeoutMs ?? 5000
  const startedAtMs = Date.now()

  return new Promise((resolve, reject) => {
    const frames: ParsedMjpegFrame[] = []
    let totalBytes = 0
    let aborted = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let reqRef: http.ClientRequest | null = null
    let resRef: http.IncomingMessage | null = null

    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      options.signal?.removeEventListener('abort', onExternalAbort)
      resRef?.destroy()
      reqRef?.destroy()
      if (err) {
        reject(err)
        return
      }
      const elapsedMs = Math.max(1, Date.now() - startedAtMs)
      const estimatedFps = frames.length > 0 ? Math.round(((frames.length * 1000) / elapsedMs) * 100) / 100 : 0
      resolve({
        statusCode: resRef?.statusCode ?? 0,
        headers: resRef?.headers ?? {},
        frames,
        totalBytes,
        elapsedMs,
        estimatedFps,
        aborted,
      })
    }

    const onExternalAbort = () => {
      aborted = true
      finish()
    }

    if (options.signal?.aborted) {
      aborted = true
      finish()
      return
    }
    options.signal?.addEventListener('abort', onExternalAbort, { once: true })

    timer = setTimeout(() => {
      if (frames.length > 0) {
        finish()
      } else {
        finish(new Error(`Timed out after ${timeoutMs}ms waiting for MJPEG frames from ${url}`))
      }
    }, timeoutMs)

    reqRef = http.get(url, (res) => {
      resRef = res
      const statusCode = res.statusCode ?? 0
      if (statusCode < 200 || statusCode >= 300) {
        finish(new Error(`Loopback stream returned HTTP ${statusCode}`))
        return
      }

      let boundaryBuf: Buffer
      try {
        boundaryBuf = Buffer.from(extractBoundary(res.headers['content-type']), 'utf8')
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
        return
      }

      let buffer: Buffer = Buffer.alloc(0)

      const drainFrames = () => {
        while (frames.length < maxFrames) {
          const boundaryIndex = buffer.indexOf(boundaryBuf)
          if (boundaryIndex < 0) break

          const headerStart = boundaryIndex + boundaryBuf.length
          const headerEnd = buffer.indexOf('\r\n\r\n', headerStart)
          if (headerEnd < 0) break

          const headerText = buffer
            .subarray(headerStart, headerEnd)
            .toString('utf8')
            .replace(/^\r?\n/, '')
          const { contentType, contentLength } = parsePartHeaders(headerText)
          const payloadStart = headerEnd + 4

          let payloadEnd = -1
          let consumeTo = -1

          if (contentLength !== null) {
            if (buffer.length < payloadStart + contentLength) break
            payloadEnd = payloadStart + contentLength
            consumeTo = payloadEnd
          } else {
            const nextBoundary = buffer.indexOf(boundaryBuf, payloadStart)
            if (nextBoundary < 0) break
            payloadEnd = nextBoundary
            if (payloadEnd >= 2 && buffer[payloadEnd - 2] === 0x0d && buffer[payloadEnd - 1] === 0x0a) {
              payloadEnd -= 2
            }
            consumeTo = nextBoundary
          }

          const payload = Buffer.from(buffer.subarray(payloadStart, payloadEnd))
          buffer = Buffer.from(buffer.subarray(consumeTo))

          const { width, height } = parseJpegDimensions(payload)
          frames.push({
            bytes: payload,
            width,
            height,
            receivedAtMs: Date.now(),
            contentType,
          })
          totalBytes += payload.length

          if (frames.length >= maxFrames) {
            finish()
            return
          }
        }
      }

      const hasIncompleteTrailingFrame = (): boolean => {
        if (buffer.length === 0) return false
        const trimmed = buffer.toString('utf8').replace(/^[\r\n\s]+/, '')
        if (trimmed.length === 0) return false

        const boundaryIdx = buffer.indexOf(boundaryBuf)
        if (boundaryIdx >= 0) {
          const afterBoundary = buffer.subarray(boundaryIdx + boundaryBuf.length)
          const afterText = afterBoundary.toString('utf8').replace(/[\r\n\s]+$/, '')
          return afterText !== '--'
        }

        return true
      }

      res.on('data', (chunk: Buffer) => {
        if (settled) return
        buffer = Buffer.concat([buffer, chunk])
        try {
          drainFrames()
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)))
        }
      })
      res.on('end', () => {
        if (settled || aborted) {
          finish()
          return
        }
        if (frames.length === 0) {
          finish(new Error(`MJPEG stream ended with 0 complete frames from ${url}`))
          return
        }
        if (hasIncompleteTrailingFrame()) {
          finish(new Error(`MJPEG stream ended with a truncated or incomplete frame from ${url}`))
          return
        }
        finish()
      })
      res.on('error', (err) => {
        if (!settled && !aborted) finish(err)
      })
    })

    reqRef.on('error', (err) => {
      if (!settled && !aborted) finish(err)
    })
  })
}
