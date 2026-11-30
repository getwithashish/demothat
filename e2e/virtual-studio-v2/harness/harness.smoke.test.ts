import http from 'node:http'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createElement, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertMinFontSizeInSource,
  assertNoColorLiteralsInSource,
  assertNoExcludedStudioControls,
  assertNoFontFamilyInSource,
  assertValidClockSnapshot,
  assertValidDiff,
  assertValidDriverAuditStatus,
  assertValidRecording,
  assertValidStudioState,
  type Recording,
  type StudioState,
} from '../contracts/studio-v2-contract'
import {
  APP_MODULES,
  importAppModule,
  MissingImplementationError,
  resolveElectronBinary,
  spawnElectronHeadlessSmoke,
} from './app-adapter'
import {
  cleanupDomHarness,
  clickElement,
  createDefaultStudioStateFixture,
  dragAndDrop,
  installDomPolyfills,
  installElectronAPIStub,
  keyDown,
  mountComponent,
  pointerEnter,
  pointerLeave,
  pointerMove,
  resetElectronAPIStub,
  setReducedMotion,
  setTheme,
} from './dom-harness'
import { createIsolatedEnv, type IsolatedTestEnv } from './env-isolation'
import { checkLoopbackAuth, parseJpegDimensions, readMjpegFrames } from './loopback-client'
import {
  createBlackStartVideo,
  createCorruptedMedia,
  createDthatArchive,
  createJpegSample,
  createSilentVideo,
  createVideoWithAudio,
  createWebmVideo,
  probeMedia,
  readDthatArchive,
} from './media-fixtures'

const activeEnvs: IsolatedTestEnv[] = []
const activeServers: http.Server[] = []
let restorePolyfills: (() => void) | null = null

async function trackEnv(prefix?: string): Promise<IsolatedTestEnv> {
  const env = await createIsolatedEnv(prefix)
  activeEnvs.push(env)
  return env
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()
    await new Promise<void>((resolve) => srv?.close(() => resolve()) ?? resolve())
  }
  resetElectronAPIStub()
  await cleanupDomHarness()
  restorePolyfills?.()
  restorePolyfills = null
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()
    await env?.cleanup()
  }
})

describe('E2E-1 Harness & Contract Smoke Suite', () => {
  describe('studio-v2-contract validators', () => {
    it('accepts valid StudioState, Recording, Diff, ClockSnapshot, and DriverAuditStatus', () => {
      const rec: Recording = {
        id: 'rec-1',
        name: 'Product Walkthrough',
        filePath: '/tmp/walkthrough.mp4',
        durationMs: 12500,
        hasAudio: true,
        thumbnailPath: '/tmp/walkthrough.jpg',
        createdAt: Date.now(),
      }
      const state: StudioState = {
        ...createDefaultStudioStateFixture(),
        recordings: [rec],
        playlist: [{ recordingId: rec.id, loop: false }],
        playback: { currentId: rec.id, positionMs: 1200, status: 'playing', playedIds: [] },
      }

      expect(() => assertValidRecording(rec)).not.toThrow()
      expect(() => assertValidStudioState(state)).not.toThrow()
      expect(() =>
        assertValidDiff({ revision: 3, patch: { ui: { mode: 'studio', hudExpanded: true } }, full: false }),
      ).not.toThrow()
      expect(() =>
        assertValidClockSnapshot({
          currentId: rec.id,
          status: 'playing',
          positionMs: 1200,
          capturedAtMonotonicMs: 5000,
          playbackRate: 1,
        }),
      ).not.toThrow()
      expect(() =>
        assertValidDriverAuditStatus({
          os: 'linux',
          cameraDriverInstalled: true,
          micDriverInstalled: false,
          cameraDevicePath: '/dev/video10',
          limitations: ['Mic loopback requires pactl null sink'],
        }),
      ).not.toThrow()
    })

    it('rejects malformed states, unknown playlist references, and out-of-range avSyncMs', () => {
      const base = createDefaultStudioStateFixture()
      expect(() => assertValidStudioState({ ...base, playlist: [{ recordingId: 'missing-id', loop: false }] })).toThrow(
        /unknown recordingId/,
      )
      expect(() => assertValidStudioState({ ...base, output: { ...base.output, avSyncMs: 5000 } })).toThrow(/avSyncMs/)
      expect(() => assertValidDiff({ revision: -1, patch: {} })).toThrow(/revision/)
      expect(() =>
        assertValidClockSnapshot({
          currentId: null,
          status: 'idle',
          positionMs: -10,
          capturedAtMonotonicMs: 0,
          playbackRate: 1,
        }),
      ).toThrow(/positionMs/)
    })

    it('enforces color literal, font floor, font-family, and excluded controls guardrails', () => {
      expect(() => assertNoColorLiteralsInSource('const x = "bg-panel text-fg" // #fff')).not.toThrow()
      expect(() => assertNoColorLiteralsInSource('const bad = "#ff00aa"', 'test.tsx')).toThrow(/#ff00aa/)
      expect(() => assertNoColorLiteralsInSource('const bad = "RGB(255, 0, 10)"', 'test.tsx')).toThrow(/RGB\(255/)
      expect(() => assertNoColorLiteralsInSource('const bad = "rgba(.5, 0, 0, 1)"', 'test.tsx')).toThrow(/rgba\(\.5/)
      expect(() => assertMinFontSizeInSource('<span className="text-[11px]" />')).not.toThrow()
      expect(() => assertMinFontSizeInSource('<span className="text-[10px]" />', 'test.tsx')).toThrow(/10px/)
      expect(() => assertMinFontSizeInSource('<span style={{ fontSize: 10 }} />', 'test.tsx')).toThrow(/fontSize: 10/)
      expect(() => assertMinFontSizeInSource("<span style={{ fontSize: '9px' }} />", 'test.tsx')).toThrow(/9px/)
      expect(() => assertNoFontFamilyInSource('fontFamily: "Arial"')).toThrow(/font-family/i)
      expect(() => assertNoExcludedStudioControls('Virtual camera  Virtual microphone  Pause recording')).not.toThrow()
      expect(() => assertNoExcludedStudioControls('Enable Mix mic in now')).toThrow(/Mix mic in/)
      expect(() => assertNoExcludedStudioControls('Send\n  to camera')).toThrow(/Send to camera/)
    })

    it('rejects malformed diff playback, idleSource, duplicate recordings, and empty playlist recordingId', () => {
      const rec: Recording = {
        id: 'rec-dup',
        name: 'Clip',
        filePath: '/tmp/clip.mp4',
        durationMs: 1000,
        hasAudio: true,
        thumbnailPath: '/tmp/clip.jpg',
        createdAt: Date.now(),
      }
      expect(() =>
        assertValidDiff({
          revision: 1,
          patch: { playback: { currentId: null, positionMs: -1, status: 'bogus', playedIds: [] } as never },
        }),
      ).toThrow(/playback/)
      expect(() =>
        assertValidDiff({
          revision: 1,
          patch: { idleSource: { type: 'screen' } as never },
        }),
      ).toThrow(/idleSource/)
      expect(() =>
        assertValidDiff({
          revision: 1,
          patch: { recordings: [rec, rec] },
        }),
      ).toThrow(/duplicate recording id/)
      expect(() =>
        assertValidDiff({
          revision: 1,
          patch: { playlist: [{ recordingId: '', loop: false }] },
        }),
      ).toThrow(/recordingId/)
    })
  })

  describe('env-isolation sandbox', () => {
    it('creates isolated directories, overrides Electron app.getPath, and cleans up cleanly', async () => {
      const env = await trackEnv('vs2-smoke-env-')
      const electronStub = await import('electron')
      const originalUserData = electronStub.app.getPath('userData')
      expect(originalUserData).toBe('/tmp')

      const restoreEnv = env.applyProcessEnv()
      const restoreApp = env.bindElectronAppStub(electronStub.app)

      expect(process.env.HOME).toBe(env.homeDir)
      expect(process.env.XDG_CONFIG_HOME).toBe(env.xdgConfigDir)
      expect(electronStub.app.getPath('userData')).toBe(env.userDataDir)
      expect(electronStub.app.getPath('home')).toBe(env.homeDir)
      expect(env.getElectronLaunchArgs()).toContain(`--user-data-dir=${env.userDataDir}`)

      restoreApp()
      restoreEnv()
      expect(electronStub.app.getPath('userData')).toBe('/tmp')

      const rootPath = env.rootDir
      await env.cleanup()
      await expect(fsp.access(rootPath)).rejects.toThrow()
    })
  })

  describe('media-fixtures real FFmpeg & .dthat archive', () => {
    it('generates and probes real MP4 (with audio, silent, black-start), WebM, and corrupt files', async () => {
      const env = await trackEnv('vs2-smoke-media-')
      const mediaDir = path.join(env.projectDir, 'fixtures')

      const avPath = await createVideoWithAudio(mediaDir, 'clip-av', 1.2, 'royalblue')
      const avProbe = await probeMedia(avPath)
      expect(avProbe.width).toBe(640)
      expect(avProbe.height).toBe(360)
      expect(avProbe.hasAudio).toBe(true)
      expect(avProbe.durationMs).toBeGreaterThanOrEqual(900)

      const silentPath = await createSilentVideo(mediaDir, 'clip-silent', 1.0)
      const silentProbe = await probeMedia(silentPath)
      expect(silentProbe.hasAudio).toBe(false)
      expect(silentProbe.width).toBe(640)

      const blackStartPath = await createBlackStartVideo(mediaDir, 'clip-black-start')
      const blackStartProbe = await probeMedia(blackStartPath)
      expect(blackStartProbe.durationMs).toBeGreaterThanOrEqual(2000)

      const webmPath = await createWebmVideo(mediaDir, 'clip-webm', 0.8)
      const webmProbe = await probeMedia(webmPath)
      expect(webmProbe.width).toBe(640)
      expect(webmProbe.hasAudio).toBe(true)

      const corruptPath = await createCorruptedMedia(mediaDir, 'clip-corrupt')
      await expect(probeMedia(corruptPath)).rejects.toThrow()
    })

    it('builds a .dthat archive compatible with real project-file-core extractProjectArchive', async () => {
      const env = await trackEnv('vs2-smoke-dthat-')
      const videoPath = await createVideoWithAudio(env.projectDir, 'source', 1.0, 'teal')
      const thumbPath = path.join(env.projectDir, 'thumb.jpg')
      await createJpegSample(thumbPath, 320, 180, 'teal')

      const dthatPath = path.join(env.projectDir, 'demo.dthat')
      await createDthatArchive(dthatPath, {
        videoPath,
        thumbnailPath: thumbPath,
        extraProjectFields: { studioSessionMarker: 'v2-smoke' },
      })

      const contents = await readDthatArchive(dthatPath)
      expect(contents.entries).toContain('manifest.json')
      expect(contents.entries).toContain('project.json')
      expect(contents.entries).toContain('media/screen.mp4')
      expect(contents.entries).toContain('thumbnail.jpg')
      expect(contents.project?.studioSessionMarker).toBe('v2-smoke')

      const projectCore = await importAppModule<{
        extractProjectArchive: (
          zipPath: string,
          destDir: string,
        ) => Promise<{ manifest: { format: number }; project: Record<string, unknown>; entries: string[] }>
      }>(APP_MODULES.M2.projectFileCore, 'M2')

      const extractDir = path.join(env.tmpDir, 'extracted')
      const extracted = await projectCore.extractProjectArchive(dthatPath, extractDir)
      expect(extracted.manifest.format).toBe(1)
      expect(extracted.project.studioSessionMarker).toBe('v2-smoke')
    })
  })

  describe('loopback-client real multipart MJPEG stream', () => {
    it('parses real JPEG frames (FFD8..FFD9), validates dimensions & FPS, handles abort, and checks 401 token rejection', async () => {
      const env = await trackEnv('vs2-smoke-mjpeg-')
      const jpegBytes = await createJpegSample(path.join(env.tmpDir, 'frame.jpg'), 640, 360, 'darkcyan')
      const expectedToken = 'smoke-secret-token'
      const boundary = 'demothatframe'

      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (reqUrl.searchParams.get('token') !== expectedToken) {
          res.writeHead(401, { 'Content-Type': 'text/plain' })
          res.end('Unauthorized')
          return
        }
        res.writeHead(200, {
          'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
          'Cache-Control': 'no-store',
        })
        const sendFrame = () => {
          if (res.writableEnded || res.destroyed) return
          res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBytes.length}\r\n\r\n`)
          res.write(jpegBytes)
          res.write('\r\n')
        }
        sendFrame()
        const timer = setInterval(sendFrame, 25)
        req.on('close', () => clearInterval(timer))
      })
      activeServers.push(server)

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP port for MJPEG test server')
      }
      const baseUrl = `http://127.0.0.1:${address.port}/preview.mjpg`

      const badAuth = await checkLoopbackAuth(`${baseUrl}?token=wrong`)
      expect(badAuth.statusCode).toBe(401)

      const capture = await readMjpegFrames(`${baseUrl}?token=${expectedToken}`, {
        maxFrames: 4,
        timeoutMs: 4000,
      })
      expect(capture.statusCode).toBe(200)
      expect(capture.frames).toHaveLength(4)
      expect(capture.frames[0].width).toBe(640)
      expect(capture.frames[0].height).toBe(360)
      expect(capture.frames[0].bytes[0]).toBe(0xff)
      expect(capture.frames[0].bytes[1]).toBe(0xd8)
      expect(capture.estimatedFps).toBeGreaterThan(0)

      const abortController = new AbortController()
      setTimeout(() => abortController.abort(), 60)
      const abortedCapture = await readMjpegFrames(`${baseUrl}?token=${expectedToken}`, {
        maxFrames: 200,
        timeoutMs: 4000,
        signal: abortController.signal,
      })
      expect(abortedCapture.aborted).toBe(true)

      const preAborted = await readMjpegFrames(`${baseUrl}?token=${expectedToken}`, {
        signal: AbortSignal.abort(),
      })
      expect(preAborted.aborted).toBe(true)
      expect(preAborted.frames).toEqual([])
    })

    it('rejects truncated HTTP 200 MJPEG streams and parses standalone 0xFF01 TEM markers', async () => {
      const env = await trackEnv('vs2-smoke-mjpeg-trunc-')
      const jpegBytes = await createJpegSample(path.join(env.tmpDir, 'frame.jpg'), 320, 180, 'navy')
      const boundary = 'truncframe'

      const truncZeroServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}` })
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: 4321\r\n\r\n`)
        res.write(jpegBytes.subarray(0, Math.floor(jpegBytes.length / 2)))
        res.end()
      })
      activeServers.push(truncZeroServer)
      await new Promise<void>((resolve) => truncZeroServer.listen(0, '127.0.0.1', resolve))
      const zeroAddr = truncZeroServer.address()
      if (!zeroAddr || typeof zeroAddr === 'string') throw new Error('Expected TCP port')
      await expect(readMjpegFrames(`http://127.0.0.1:${zeroAddr.port}/preview.mjpg`)).rejects.toThrow(
        /0 complete frames/,
      )

      const truncTailServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}` })
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBytes.length}\r\n\r\n`)
        res.write(jpegBytes)
        res.write('\r\n')
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: 4321\r\n\r\n`)
        res.write(jpegBytes.subarray(0, 128))
        res.end()
      })
      activeServers.push(truncTailServer)
      await new Promise<void>((resolve) => truncTailServer.listen(0, '127.0.0.1', resolve))
      const tailAddr = truncTailServer.address()
      if (!tailAddr || typeof tailAddr === 'string') throw new Error('Expected TCP port')
      await expect(readMjpegFrames(`http://127.0.0.1:${tailAddr.port}/preview.mjpg`, { maxFrames: 5 })).rejects.toThrow(
        /truncated or incomplete/,
      )

      // Minimal valid JPEG with standalone 0xFF01 (TEM) marker before SOF0 (640x360)
      const temJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0x01, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x68, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00, 0xff,
        0xd9,
      ])
      expect(parseJpegDimensions(temJpeg)).toEqual({ width: 640, height: 360 })
    })
  })

  describe('dom-harness jsdom + React 18 + electronAPI stub', () => {
    it('mounts React 18 components, dispatches interactions, toggles reduced-motion & theme, and resets electronAPI', async () => {
      restorePolyfills = installDomPolyfills()
      setTheme('dark')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      const stub = installElectronAPIStub()
      let observedReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      expect(observedReducedMotion).toBe(false)
      window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', (evt) => {
        observedReducedMotion = evt.matches
      })
      setReducedMotion(true)
      expect(observedReducedMotion).toBe(true)

      const events: string[] = []
      const mounted = await mountComponent(
        createElement(
          'div',
          { role: 'group', 'aria-label': 'Smoke Studio Card' },
          createElement(
            'button',
            {
              type: 'button',
              onClick: () => {
                events.push('click')
                void (
                  window as unknown as {
                    electronAPI: { studioV2: { dispatch: (a: unknown) => Promise<unknown> } }
                  }
                ).electronAPI.studioV2.dispatch({ type: 'ui/set-mode', mode: 'studio' })
              },
              onPointerEnter: () => events.push('enter'),
              onPointerMove: () => events.push('move'),
              onPointerLeave: () => events.push('leave'),
              onKeyDown: (e: { key: string }) => events.push(`key:${e.key}`),
            },
            'Play Smoke Clip',
          ),
          createElement(
            'div',
            {
              role: 'status',
              onDrop: () => events.push('drop'),
            },
            'Drop target',
          ),
        ),
      )

      const button = mounted.getByRole('button', 'Play Smoke Clip')
      const dropZone = mounted.getByRole('status')

      await clickElement(button)
      await pointerEnter(button)
      await pointerMove(button, { clientX: 42, clientY: 10 })
      await pointerLeave(button)
      await keyDown(button, 'Enter')
      await dragAndDrop(button, dropZone)

      expect(events).toEqual(['click', 'enter', 'move', 'leave', 'key:Enter', 'drop'])
      expect(stub.dispatchedActions).toHaveLength(1)
      expect(stub.getStudioState().ui.mode).toBe('studio')

      await mounted.unmount()
      resetElectronAPIStub()
      expect((window as unknown as { electronAPI?: unknown }).electronAPI).toBeUndefined()
    })

    it('supports label/role/multi-child queries, cleans up Node JSDOM globals, and avoids act() warnings on RollingNumber', async () => {
      restorePolyfills = installDomPolyfills()
      installElectronAPIStub()

      const { RollingNumber } = await importAppModule<{
        RollingNumber: ComponentType<{ value: string | number }>
      }>(APP_MODULES.M1.rollingNumber, 'M1')

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const mounted = await mountComponent(
          createElement(
            'div',
            null,
            createElement('h2', null, 'Audio Controls'),
            createElement('label', { htmlFor: 'vol-slider' }, 'Clip volume'),
            createElement('input', { id: 'vol-slider', type: 'range' }),
            createElement('label', null, 'Mirror output', createElement('input', { type: 'checkbox' })),
            createElement('input', { 'aria-label': 'Clip name' }),
            createElement(
              'select',
              { 'aria-label': 'Webcam source' },
              createElement('option', { value: 'cam1' }, 'Built-in Camera'),
            ),
            createElement('p', null, 'Drivers ready, ', createElement('span', null, '1080p'), ', 30 fps'),
            createElement(RollingNumber, { value: '00:12' }),
          ),
        )

        expect(mounted.getByRole('heading', 'Audio Controls').tagName).toBe('H2')
        expect(mounted.getByLabelText('Clip volume').id).toBe('vol-slider')
        expect(mounted.getByRole('checkbox', 'Mirror output').tagName).toBe('INPUT')
        expect(mounted.getByRole('textbox', 'Clip name').tagName).toBe('INPUT')
        expect(mounted.getByRole('combobox', 'Webcam source').tagName).toBe('SELECT')
        expect(mounted.queryByText('Drivers ready, 1080p, 30 fps')?.tagName).toBe('P')
        expect(mounted.getByText('Drivers ready, 1080p, 30 fps').tagName).toBe('P')

        setReducedMotion(true)
        const actWarnings = errorSpy.mock.calls.filter((args) => args.join(' ').includes('not wrapped in act'))
        expect(actWarnings).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }

      await cleanupDomHarness()
      restorePolyfills?.()
      restorePolyfills = null
      expect((globalThis as { window?: unknown }).window).toBeUndefined()

      // Subsequent JSDOM creation after cleanup must work cleanly without reusing a closed window
      restorePolyfills = installDomPolyfills()
      const secondMount = await mountComponent(createElement('button', { type: 'button' }, 'Fresh Window'))
      expect(secondMount.getByRole('button', 'Fresh Window').textContent).toBe('Fresh Window')
    })

    it('mounts EditorPage, RecorderPage, SettingsModal, and MiniHudPage with installElectronAPIStub without TypeErrors', async () => {
      restorePolyfills = installDomPolyfills()
      const stub = installElectronAPIStub()
      const winControls = await (
        stub.api.getWindowControlsConfig as () => Promise<{
          leftButtons: string[]
          rightButtons: string[]
          placement: string
          variant: string
          appearance: string
        }>
      )()
      expect(Array.isArray(winControls.leftButtons)).toBe(true)
      expect(Array.isArray(winControls.rightButtons)).toBe(true)
      expect(winControls.placement).toMatch(/^(left|right)$/)
      expect(winControls.appearance).toMatch(/^(light|dark)$/)

      const [{ EditorPage }, { RecorderPage }, { SettingsModal }, { MiniHudPage }] = await Promise.all([
        importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3'),
        importAppModule<{ RecorderPage: ComponentType }>(APP_MODULES.M3.recorderPage, 'M3'),
        importAppModule<{ SettingsModal: ComponentType<{ isOpen: boolean; onClose: () => void }> }>(
          APP_MODULES.M3.settingsModal,
          'M3',
        ),
        importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4'),
      ])

      const editorMount = await mountComponent(createElement(EditorPage))
      expect(editorMount.container.innerHTML.length).toBeGreaterThan(0)
      await editorMount.unmount()

      const recorderMount = await mountComponent(createElement(RecorderPage))
      expect(recorderMount.container.innerHTML.length).toBeGreaterThan(0)
      await recorderMount.unmount()

      const settingsMount = await mountComponent(createElement(SettingsModal, { isOpen: true, onClose: () => {} }))
      expect(settingsMount.getByRole('heading', 'Settings').tagName).toBe('H2')
      await settingsMount.unmount()

      const hudMount = await mountComponent(createElement(MiniHudPage))
      expect(hudMount.getByText('ON AIR').textContent).toBe('ON AIR')
      await hudMount.unmount()
    })
  })

  describe('app-adapter opaque resolver & Electron binary smoke', () => {
    it('imports M2 recordingManager and preload cleanly via E2E electron stub', async () => {
      const recordingManager = await importAppModule(APP_MODULES.M2.recordingManager, 'M2')
      expect(typeof recordingManager.getSystemAudioWriter).toBe('function')

      const preload = await importAppModule<{ electronAPI: Record<string, unknown> }>(APP_MODULES.M2.preload, 'M2')
      expect(typeof preload.electronAPI.transcribeStatus).toBe('function')
      expect(typeof preload.electronAPI.onTranscribeProgress).toBe('function')
      expect(typeof preload.electronAPI.onRecordingStarted).toBe('function')
    })

    it('resolves existing M1 modules, throws MissingImplementationError for unbuilt M2-M4 modules, and launches Electron --version', async () => {
      const featureFlagsMod = await importAppModule<{
        DEFAULT_FEATURE_FLAGS: { virtualStudioV2: boolean }
      }>(APP_MODULES.M1.featureFlags, 'M1')
      expect(typeof featureFlagsMod.DEFAULT_FEATURE_FLAGS.virtualStudioV2).toBe('boolean')

      await expect(
        importAppModule('electron/main/features/virtual-studio/definitely-missing.ts', 'M2'),
      ).rejects.toThrow(MissingImplementationError)

      const electronBin = resolveElectronBinary()
      expect(electronBin).toContain('electron')

      const env = await trackEnv('vs2-smoke-electron-')
      const result = await spawnElectronHeadlessSmoke({
        args: ['--version'],
        env,
        timeoutMs: 8000,
      })
      expect(result.timedOut).toBe(false)
      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim()).toMatch(/^v\d+\.\d+\.\d+/)
    })
  })
})
