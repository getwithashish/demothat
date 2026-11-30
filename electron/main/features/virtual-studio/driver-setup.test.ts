import { describe, expect, it, vi, beforeEach } from 'vitest'

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void

const mockExecFile = vi.fn()

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}))

vi.mock('node:fs', () => ({
  promises: {
    access: vi.fn(),
    readdir: vi.fn().mockResolvedValue([]),
    readFile: vi.fn(),
  },
}))

const mockGetMediaAccessStatus = vi.fn((_kind?: unknown) => 'granted')

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
  },
  systemPreferences: {
    getMediaAccessStatus: (kind: unknown) => mockGetMediaAccessStatus(kind),
  },
}))

vi.mock('electron-log/main', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

import {
  auditDrivers,
  checkVirtualDrivers,
  detectSetupSteps,
  ensureLinuxCameraDriver,
  teardownLinuxCameraDriver,
  checkLinuxAudioSink,
  ensureLinuxAudioSink,
  teardownLinuxAudioSink,
  installDriver,
  installLinuxDriver,
} from './driver-setup'
import { promises as fs } from 'node:fs'

describe('driver-setup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('Linux Driver Teardown & Lifecycle', () => {
    it('teardownLinuxCameraDriver unloads v4l2loopback kernel module via passwordless sudo', async () => {
      mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        expect(file).toBe('sudo')
        expect(args).toEqual(['-n', 'modprobe', '-r', 'v4l2loopback'])
        cb(null, '', '')
      })

      const res = await teardownLinuxCameraDriver()
      expect(res.success).toBe(true)
    })

    it('teardownLinuxAudioSink unloads both demothat_sink and demothat_mic modules from PulseAudio/PipeWire', async () => {
      const unloaded: string[] = []
      mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (args[0] === 'list') {
          // Output simulating pactl list short modules
          const sampleOutput = `12\tmodule-always-sink\t\n42\tmodule-null-sink\tsink_name=demothat_sink\tsink_properties=device.description=DemoThat_Virtual_Audio_Backend\n43\tmodule-remap-source\tmaster=demothat_sink.monitor source_name=demothat_mic source_properties=device.description=DemoThat_Virtual_Microphone\n55\tmodule-native-protocol-unix\t\n`
          cb(null, sampleOutput, '')
        } else if (args[0] === 'unload-module') {
          unloaded.push(args[1])
          cb(null, '', '')
        } else {
          cb(new Error(`unexpected exec: ${file} ${args.join(' ')}`), '', '')
        }
      })

      const res = await teardownLinuxAudioSink()
      expect(res.success).toBe(true)
      expect(unloaded).toEqual(['42', '43'])
    })

    it('teardownLinuxCameraDriver handles sudo failure gracefully without throwing', async () => {
      mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        const err = new Error('Module v4l2loopback is in use') as Error & { code?: number }
        err.code = 1
        cb(err, '', 'Module is in use')
      })

      const res = await teardownLinuxCameraDriver()
      expect(res.success).toBe(false)
      expect(res.error).toContain('Module is in use')
    })

    it('teardownLinuxAudioSink succeeds when no demothat modules are loaded', async () => {
      mockExecFile.mockImplementation((file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        expect(file).toBe('pactl')
        cb(null, '12\tmodule-always-sink\t\n', '')
      })

      const res = await teardownLinuxAudioSink()
      expect(res.success).toBe(true)
    })

    describe('checkLinuxAudioSink', () => {
      it('returns true when demothat_mic source and demothat_sink sink exist', async () => {
        mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          expect(file).toBe('pactl')
          if (args[0] === 'list' && args[2] === 'sources') {
            cb(null, '51\talldev\n8890\tdemothat_mic\tPipeWire\n', '')
          } else if (args[0] === 'list' && args[2] === 'sinks') {
            cb(null, '51\talldev\n8883\tdemothat_sink\tPipeWire\n', '')
          } else {
            cb(new Error(`unexpected exec: ${file} ${args.join(' ')}`), '', '')
          }
        })

        const res = await checkLinuxAudioSink()
        expect(res).toBe(true)
      })

      it('returns false when demothat_mic source is missing', async () => {
        mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          expect(file).toBe('pactl')
          if (args[0] === 'list' && args[2] === 'sources') {
            cb(null, '51\tdefault_source\n', '')
          } else if (args[0] === 'list' && args[2] === 'sinks') {
            cb(null, '8883\tdemothat_sink\tPipeWire\n', '')
          } else {
            cb(new Error(`unexpected exec: ${file} ${args.join(' ')}`), '', '')
          }
        })

        const res = await checkLinuxAudioSink()
        expect(res).toBe(false)
      })

      it('returns false when demothat_sink sink is missing', async () => {
        mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          expect(file).toBe('pactl')
          if (args[0] === 'list' && args[2] === 'sources') {
            cb(null, '8890\tdemothat_mic\tPipeWire\n', '')
          } else if (args[0] === 'list' && args[2] === 'sinks') {
            cb(null, '51\tdefault_sink\n', '')
          } else {
            cb(new Error(`unexpected exec: ${file} ${args.join(' ')}`), '', '')
          }
        })

        const res = await checkLinuxAudioSink()
        expect(res).toBe(false)
      })

      it('returns false on error', async () => {
        mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
          cb(new Error('pactl not found'), '', 'command not found')
        })

        const res = await checkLinuxAudioSink()
        expect(res).toBe(false)
      })
    })

    describe('ensureLinuxAudioSink', () => {
      it('enforces unmute & 100% volume when demothat_mic sink and demothat_source already exist', async () => {
        const executedCommands: string[][] = []
        mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          expect(file).toBe('pactl')
          executedCommands.push(args)
          if (args[0] === 'list' && args[2] === 'sinks') {
            cb(null, '8883\tdemothat_mic\tPipeWire\n', '')
          } else if (args[0] === 'list' && args[2] === 'sources') {
            cb(null, '8884\tdemothat_source\tPipeWire\n', '')
          } else if (
            (args[0] === 'set-source-mute' && args[2] === '0') ||
            (args[0] === 'set-source-volume' && args[2] === '65536') ||
            (args[0] === 'set-sink-mute' && args[2] === '0') ||
            (args[0] === 'set-sink-volume' && args[2] === '65536')
          ) {
            cb(null, '', '')
          } else {
            cb(new Error(`unexpected command ${args.join(' ')}`), '', '')
          }
        })

        const res = await ensureLinuxAudioSink()
        expect(res.success).toBe(true)
        expect(executedCommands[0]).toEqual(['list', 'short', 'sinks'])
        expect(executedCommands[1]).toEqual(['list', 'short', 'sources'])
      })

      it('creates module-null-sink demothat_mic and module-remap-source demothat_source when missing', async () => {
        const executedCommands: string[][] = []
        mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          expect(file).toBe('pactl')
          executedCommands.push(args)
          if (args[0] === 'list' && args[2] === 'sinks') {
            cb(null, '51\tdefault_sink\n', '')
          } else if (args[0] === 'list' && args[2] === 'sources') {
            cb(null, '52\tdefault_source\n', '')
          } else if (args[0] === 'load-module' && args[1] === 'module-null-sink') {
            expect(args).toEqual([
              'load-module',
              'module-null-sink',
              'sink_name=demothat_mic',
              'sink_properties=device.description=DemoThat_Virtual_Audio_Backend',
            ])
            cb(null, '101\n', '')
          } else if (args[0] === 'load-module' && args[1] === 'module-remap-source') {
            expect(args).toEqual([
              'load-module',
              'module-remap-source',
              'master=demothat_mic.monitor',
              'source_name=demothat_source',
              'source_properties=device.description=DemoThat_Virtual_Microphone',
            ])
            cb(null, '102\n', '')
          } else if (
            (args[0] === 'set-source-mute' && args[2] === '0') ||
            (args[0] === 'set-source-volume' && args[2] === '65536') ||
            (args[0] === 'set-sink-mute' && args[2] === '0') ||
            (args[0] === 'set-sink-volume' && args[2] === '65536')
          ) {
            cb(null, '', '')
          } else {
            cb(new Error(`unexpected command ${args.join(' ')}`), '', '')
          }
        })

        const res = await ensureLinuxAudioSink()
        expect(res.success).toBe(true)
        expect(executedCommands[0]).toEqual(['list', 'short', 'sinks'])
        expect(executedCommands[1]).toEqual(['list', 'short', 'sources'])
        expect(executedCommands[2][1]).toBe('module-null-sink')
        expect(executedCommands[3][1]).toBe('module-remap-source')
      })

      it('returns error if loading module-null-sink fails', async () => {
        mockExecFile.mockImplementation((_file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          if (args[0] === 'list' && args[2] === 'sinks') {
            cb(null, '', '')
          } else if (args[0] === 'list' && args[2] === 'sources') {
            cb(null, '', '')
          } else if (args[0] === 'load-module' && args[1] === 'module-null-sink') {
            const err = new Error('load failed') as Error & { code?: number }
            err.code = 1
            cb(err, '', 'Failed to load module')
          } else {
            cb(null, '', '')
          }
        })

        const res = await ensureLinuxAudioSink()
        expect(res.success).toBe(false)
        expect(res.error).toContain('Failed to load module')
      })
    })

    it('ensureLinuxCameraDriver checks camera status and executes passwordless sudo if needed', async () => {
      // Driver not loaded initially
      vi.mocked(fs.access).mockRejectedValueOnce(new Error('ENOENT'))
      mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (file === 'lsmod') {
          cb(null, 'snd_pcm 12345 1', '')
        } else if (file === 'sudo') {
          expect(args).toEqual([
            '-n',
            'modprobe',
            'v4l2loopback',
            'video_nr=10',
            'card_label=DemoThat Virtual Camera',
            'exclusive_caps=1',
            'max_buffers=4',
          ])
          cb(null, '', '')
        } else {
          cb(null, '', '')
        }
      })

      const res = await ensureLinuxCameraDriver()
      expect(res.success).toBe(true)
    })

    it('installLinuxDriver sets up v4l2loopback and creates passwordless sudoers rule via pkexec', async () => {
      mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (file === 'pkexec') {
          expect(args[0]).toBe('sh')
          expect(args[2]).toContain('modprobe v4l2loopback')
          expect(args[2]).toContain('/etc/sudoers.d/demothat-v4l2')
          cb(null, '', '')
        } else if (file === 'pactl') {
          cb(null, '', '')
        } else {
          cb(null, '', '')
        }
      })

      const res = await installLinuxDriver()
      expect(res.success).toBe(true)
    })
  })

  describe('Honest Cross-Platform Driver Audit & Setup Detection (V2)', () => {
    it('auditDrivers(win32) returns micDriverInstalled=false when no virtual audio exists (never fakes true)', async () => {
      mockExecFile.mockImplementation((file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (file === 'reg') {
          const err = new Error('not found') as Error & { code?: number }
          err.code = 1
          cb(err, '', 'ERROR: The system was unable to find the specified registry key')
        } else {
          cb(null, '', '[dshow @ 00] DirectShow video devices\n[dshow @ 00]  "Integrated Webcam"\n')
        }
      })

      const audit = await auditDrivers('win32')
      expect(audit.os).toBe('win32')
      expect(audit.cameraDriverInstalled).toBe(false)
      expect(audit.micDriverInstalled).toBe(false)
      expect(audit.limitations?.length).toBeGreaterThan(0)

      const v1 = await checkVirtualDrivers('win32')
      expect(v1.cameraDriverInstalled).toBe(false)
      expect(v1.micDriverInstalled).toBe(false)
    })

    it('auditDrivers(win32) detects OBS Virtual Camera & VB-Audio Virtual Cable via DirectShow', async () => {
      mockExecFile.mockImplementation((file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (file === 'reg') {
          const err = new Error('not found') as Error & { code?: number }
          err.code = 1
          cb(err, '', '')
        } else {
          const dshowOutput = [
            '[dshow @ 01] "OBS Virtual Camera" (video)',
            '[dshow @ 01] "CABLE Output (VB-Audio Virtual Cable)" (audio)',
          ].join('\n')
          cb(null, '', dshowOutput)
        }
      })

      const audit = await auditDrivers('win32')
      expect(audit.cameraDriverInstalled).toBe(true)
      expect(audit.micDriverInstalled).toBe(true)
    })

    it('installDriver(win32) checks demothat-vcam.dll before regsvr32 and returns honest instructions if missing', async () => {
      vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'))
      mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        const err = new Error('not found') as Error & { code?: number }
        err.code = 1
        cb(err, '', '')
      })

      const res = await installDriver('win32')
      expect(res.success).toBe(false)
      expect(res.requiresManualApproval).toBe(true)
      expect(res.instructions).toContain('OBS Virtual Camera')
      expect(mockExecFile).not.toHaveBeenCalledWith(
        'powershell.exe',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      )
    })

    it('auditDrivers(darwin) returns micDriverInstalled=false when no HAL audio driver exists (never fakes true)', async () => {
      vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'))
      vi.mocked(fs.readdir).mockResolvedValue([])
      mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        cb(null, '', '')
      })

      const audit = await auditDrivers('darwin')
      expect(audit.os).toBe('darwin')
      expect(audit.cameraDriverInstalled).toBe(false)
      expect(audit.micDriverInstalled).toBe(false)
      expect(audit.limitations?.length).toBeGreaterThan(0)
    })

    it('auditDrivers(darwin) detects OBS DAL plugin & BlackHole HAL driver', async () => {
      vi.mocked(fs.access).mockImplementation(async (p) => {
        if (String(p).includes('obs-mac-virtualcam.plugin')) return undefined
        throw new Error('ENOENT')
      })
      vi.mocked(fs.readdir).mockResolvedValue(['BlackHole2ch.driver'] as unknown as Awaited<
        ReturnType<typeof fs.readdir>
      >)

      const audit = await auditDrivers('darwin')
      expect(audit.cameraDriverInstalled).toBe(true)
      expect(audit.micDriverInstalled).toBe(true)
    })

    it('installDriver(darwin) returns honest manual approval instructions when native driver is absent', async () => {
      vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'))
      vi.mocked(fs.readdir).mockResolvedValue([])
      mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        cb(null, '', '')
      })

      const res = await installDriver('darwin')
      expect(res.success).toBe(false)
      expect(res.requiresManualApproval).toBe(true)
      expect(res.instructions).toContain('BlackHole')
    })

    it('auditDrivers(linux) catches EACCES on /dev/video10 and reports permission limitation', async () => {
      vi.mocked(fs.access).mockImplementation(async (p, mode) => {
        if (String(p) === '/sys/module/v4l2loopback') return undefined
        if (String(p) === '/dev/video10' && mode !== undefined) {
          const err = new Error('EACCES') as Error & { code?: string }
          err.code = 'EACCES'
          throw err
        }
        return undefined
      })
      vi.mocked(fs.readdir).mockResolvedValue([])
      mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (file === 'pactl' && args[2] === 'sources') {
          cb(null, '8890\tdemothat_source\n', '')
        } else if (file === 'pactl' && args[2] === 'sinks') {
          cb(null, '8883\tdemothat_mic\n', '')
        } else {
          cb(null, '', '')
        }
      })

      const audit = await auditDrivers('linux')
      expect(audit.cameraDriverInstalled).toBe(false)
      expect(audit.micDriverInstalled).toBe(true)
      expect(audit.details).toContain('Permission denied')
      expect(audit.limitations?.some((l) => l.includes('R_OK|W_OK'))).toBe(true)
    })

    it('auditDrivers(linux) catches ENOENT on fallback /dev/video10 and reports missing device limitation', async () => {
      vi.mocked(fs.access).mockImplementation(async (p, mode) => {
        if (String(p) === '/sys/module/v4l2loopback') return undefined
        if (String(p) === '/dev/video10') {
          const err = new Error('ENOENT') as Error & { code?: string }
          err.code = 'ENOENT'
          throw err
        }
        return mode === undefined ? undefined : undefined
      })
      vi.mocked(fs.readdir).mockResolvedValue([])
      mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        if (file === 'pactl' && args[2] === 'sources') {
          cb(null, '8890\tdemothat_source\n', '')
        } else if (file === 'pactl' && args[2] === 'sinks') {
          cb(null, '8883\tdemothat_mic\n', '')
        } else {
          cb(null, '', '')
        }
      })

      const audit = await auditDrivers('linux')
      expect(audit.cameraDriverInstalled).toBe(false)
      expect(audit.micDriverInstalled).toBe(true)
      expect(audit.details).toContain('/dev/video10')
      expect(audit.limitations?.some((l) => l.includes('ENOENT') || l.includes('/dev/video10'))).toBe(true)
    })

    it('auditDrivers(linux) handles unexpected access errors (e.g. ENODEV, EIO) conservatively', async () => {
      for (const code of ['ENODEV', 'EIO'] as const) {
        vi.mocked(fs.access).mockImplementation(async (p) => {
          if (String(p) === '/sys/module/v4l2loopback') return undefined
          if (String(p) === '/dev/video10') {
            const err = new Error(`${code} failure`) as Error & { code?: string }
            err.code = code
            throw err
          }
          return undefined
        })
        vi.mocked(fs.readdir).mockResolvedValue([])
        mockExecFile.mockImplementation((file: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
          if (file === 'pactl' && args[2] === 'sources') {
            cb(null, '8890\tdemothat_source\n', '')
          } else if (file === 'pactl' && args[2] === 'sinks') {
            cb(null, '8883\tdemothat_mic\n', '')
          } else {
            cb(null, '', '')
          }
        })

        const audit = await auditDrivers('linux')
        expect(audit.cameraDriverInstalled).toBe(false)
        expect(audit.micDriverInstalled).toBe(true)
        expect(audit.details).toContain(code)
        expect(audit.details).toContain('/dev/video10')
        expect(audit.limitations?.some((l) => l.includes(code) && l.includes('/dev/video10'))).toBe(true)
      }
    })

    it('detectSetupSteps validates drivers, macOS permissions, and tested reset on missing driver', async () => {
      vi.mocked(fs.access).mockImplementation(async (p) => {
        if (String(p).includes('obs-mac-virtualcam.plugin')) return undefined
        throw new Error('ENOENT')
      })
      vi.mocked(fs.readdir).mockResolvedValue(['BlackHole2ch.driver'] as unknown as Awaited<
        ReturnType<typeof fs.readdir>
      >)
      mockGetMediaAccessStatus.mockReturnValue('granted')

      const readySteps = await detectSetupSteps({
        platform: 'darwin',
        existingSteps: { driver: false, permissions: false, tested: true },
      })
      expect(readySteps).toEqual({ driver: true, permissions: true, tested: true })

      // Revoking mic permission marks permissions=false and resets tested=false
      mockGetMediaAccessStatus.mockImplementation((kind: unknown) => (kind === 'microphone' ? 'denied' : 'granted'))
      const revokedSteps = await detectSetupSteps({
        platform: 'darwin',
        existingSteps: { driver: true, permissions: true, tested: true },
      })
      expect(revokedSteps).toEqual({ driver: true, permissions: false, tested: false })
    })
  })
})
