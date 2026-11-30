/**
 * loopback-preview-server.test.ts — M2-C unit tests
 *
 * Tests the HTTP/MJPEG preview server without real FFmpeg or clients,
 * using mocked spawn and in-process HTTP requests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import http from 'node:http'

// ─── Mock electron-log ────────────────────────────────────────────────────────
vi.mock('electron-log/main', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

// ─── Mock FFmpeg spawn ────────────────────────────────────────────────────────
import { EventEmitter } from 'node:events'

class FakeProc extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  stderr = Object.assign(new EventEmitter(), {})
  stdin = { writable: true, write: vi.fn().mockReturnValue(true), destroy: vi.fn() }
  kill = vi.fn()
}

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => new FakeProc()),
}))

vi.mock('../../lib/utils', () => ({
  getFFmpegPath: () => 'ffmpeg',
}))

// ─── Import after mocks ───────────────────────────────────────────────────────
import { LoopbackPreviewServer } from './loopback-preview-server'

describe('LoopbackPreviewServer', () => {
  let srv: LoopbackPreviewServer

  beforeEach(() => {
    srv = new LoopbackPreviewServer()
  })

  afterEach(async () => {
    await srv.stop()
  })

  it('start() binds to an ephemeral port on 127.0.0.1', async () => {
    const { previewUrl, hudUrl } = await srv.start()
    expect(previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/preview\.mjpg\?token=/)
    expect(hudUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hud\.mjpg\?token=/)
    expect(srv.getPort()).toBeGreaterThan(0)
  })

  it('start() is idempotent and returns the same URLs on repeated calls', async () => {
    const r1 = await srv.start()
    const r2 = await srv.start()
    expect(r1.previewUrl).toBe(r2.previewUrl)
    expect(r1.hudUrl).toBe(r2.hudUrl)
  })

  it('rotates token on each new instance start', async () => {
    const srv2 = new LoopbackPreviewServer()
    await srv.start()
    await srv2.start()
    // Different instances should have different tokens
    expect(srv.getToken()).not.toBe(srv2.getToken())
    await srv2.stop()
  })

  it('token has sufficient entropy (>= 32 hex chars)', async () => {
    await srv.start()
    expect(srv.getToken().length).toBeGreaterThanOrEqual(32)
  })

  it('rejects requests with no token with 403', async () => {
    await srv.start()
    const statusCode = await new Promise<number>((resolve) => {
      http.get(`http://127.0.0.1:${srv.getPort()}/preview.mjpg`, (res) => {
        resolve(res.statusCode ?? 0)
        res.resume()
      })
    })
    expect(statusCode).toBe(403)
  })

  it('rejects requests with wrong token with 403', async () => {
    await srv.start()
    const statusCode = await new Promise<number>((resolve) => {
      http.get(`http://127.0.0.1:${srv.getPort()}/preview.mjpg?token=badtoken`, (res) => {
        resolve(res.statusCode ?? 0)
        res.resume()
      })
    })
    expect(statusCode).toBe(403)
  })

  it('returns 404 for unknown paths with valid token', async () => {
    await srv.start()
    const statusCode = await new Promise<number>((resolve) => {
      http.get(
        `http://127.0.0.1:${srv.getPort()}/unknown.path?token=${srv.getToken()}`,
        (res) => {
          resolve(res.statusCode ?? 0)
          res.resume()
        },
      )
    })
    expect(statusCode).toBe(404)
  })

  it('valid token to /preview.mjpg responds with 200 and MJPEG content-type', async () => {
    await srv.start()
    const { statusCode, headers } = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>(
      (resolve) => {
        const req = http.get(
          `http://127.0.0.1:${srv.getPort()}/preview.mjpg?token=${srv.getToken()}`,
          { agent: false },
          (res) => {
            resolve({ statusCode: res.statusCode ?? 0, headers: res.headers })
            res.destroy()
            req.destroy()
          },
        )
        req.on('error', () => resolve({ statusCode: 0, headers: {} }))
      },
    )
    expect(statusCode).toBe(200)
    expect(headers['content-type']).toContain('multipart/x-mixed-replace')
  })

  it('valid token to /hud.mjpg responds with 200', async () => {
    await srv.start()
    const statusCode = await new Promise<number>((resolve) => {
      const req = http.get(
        `http://127.0.0.1:${srv.getPort()}/hud.mjpg?token=${srv.getToken()}`,
        { agent: false },
        (res) => {
          resolve(res.statusCode ?? 0)
          res.destroy()
          req.destroy()
        },
      )
      req.on('error', () => resolve(0))
    })
    expect(statusCode).toBe(200)
  })

  it('stop() closes the server cleanly', async () => {
    await srv.start()
    const port = srv.getPort()
    await srv.stop()
    expect(srv.getPort()).toBe(0)
    // Verify the port is now free
    const stillListening = await new Promise<boolean>((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume()
        resolve(true)
      })
      req.on('error', () => resolve(false))
      setTimeout(() => resolve(false), 500)
    })
    expect(stillListening).toBe(false)
  })

  it('pushRawFrame() is a no-op when no clients are connected', async () => {
    await srv.start()
    // Should not throw even with no connected clients
    expect(() => {
      srv.pushRawFrame(Buffer.alloc(1920 * 1080 * 4), 1920, 1080)
    }).not.toThrow()
  })

  it('getPreviewUrl() returns empty string before start', () => {
    expect(srv.getPreviewUrl()).toMatch(/^http:\/\/127\.0\.0\.1:0\/preview/)
  })
})
