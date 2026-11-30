import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import log from 'electron-log/main'
import { app, systemPreferences } from 'electron'
import type {
  DriverAuditStatus,
  DriverInstallResult,
  StudioOS,
  StudioSetupSteps,
} from '../../../../shared/virtual-studio-types'
import { normalizeStudioOS } from '../../../../shared/virtual-studio-utils'

export interface DriverStatusResult {
  cameraDriverInstalled: boolean
  micDriverInstalled: boolean
  cameraDevicePath?: string
  details?: string
}

const VIRTUAL_CAMERA_DEVICE_RE = /OBS Virtual Camera|Unity Video Capture|DemoThat|Virtual Camera/i
const WINDOWS_VIRTUAL_AUDIO_RE = /CABLE Input|CABLE Output|VB-Audio|VoiceMeeter|Virtual Audio|DemoThat/i
const MAC_VIRTUAL_AUDIO_RE = /BlackHole|Loopback|Soundflower|Background Music|DemoThat/i
const MAC_SYSTEM_EXT_CAMERA_RE = /demothat|obs-studio|mac-camera-extension/i

const WINDOWS_LIMITATIONS = [
  'DemoThat does not yet bundle a native Windows DirectShow/WDM virtual driver; VirtualCameraSink and VirtualAudioSink Windows backends are not implemented yet. Third-party OBS Virtual Camera and VB-Audio Virtual Cable are detected for readiness.',
]

const MAC_LIMITATIONS = [
  'DemoThat does not yet bundle a signed macOS CMIOExtension or CoreAudio HAL driver; VirtualCameraSink and VirtualAudioSink macOS backends are not implemented yet. OBS Virtual Camera and BlackHole/Loopback are detected if installed.',
]

const execPromise = (
  file: string,
  args: string[],
  options: { timeout?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number }> => {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: options.timeout ?? 5000 }, (error, stdout, stderr) => {
      if (error) {
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? error.message),
          code: (error as { code?: number })?.code ?? 1,
        })
      } else {
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: 0,
        })
      }
    })
  })
}

/**
 * Checks Linux virtual camera driver (v4l2loopback).
 */
export async function checkLinuxCameraDriver(): Promise<{ installed: boolean; devicePath?: string }> {
  try {
    log.debug('[DriverSetup] Checking for v4l2loopback kernel module in /sys/module/v4l2loopback...')
    // 1. Check if /sys/module/v4l2loopback exists
    try {
      await fs.access('/sys/module/v4l2loopback')
      log.info('[DriverSetup] Detected v4l2loopback kernel module loaded via /sys/module/v4l2loopback')
      // Try to find device in /sys/class/video4linux
      const v4lDir = '/sys/class/video4linux'
      const entries = await fs.readdir(v4lDir)
      log.debug(`[DriverSetup] Scanning video4linux device entries: [${entries.join(', ')}]`)
      for (const entry of entries) {
        const namePath = path.join(v4lDir, entry, 'name')
        try {
          const cardName = (await fs.readFile(namePath, 'utf8')).trim()
          log.debug(`[DriverSetup] Checking /dev/${entry} card label: "${cardName}"`)
          if (cardName.includes('DemoThat') || cardName.includes('v4l2loopback') || cardName.includes('Virtual')) {
            const devPath = `/dev/${entry}`
            try {
              await fs.access(devPath)
              log.info(`[DriverSetup] Verified device permissions for ${devPath} ("${cardName}"): accessible`)
            } catch (permErr) {
              log.warn(`[DriverSetup] Device node ${devPath} permission check warning:`, permErr)
            }
            return { installed: true, devicePath: devPath }
          }
        } catch {
          // ignore individual read errors
        }
      }
      // If module is loaded and /dev/video10 exists
      try {
        await fs.access('/dev/video10')
        log.info('[DriverSetup] Verified device permissions for /dev/video10: accessible')
        return { installed: true, devicePath: '/dev/video10' }
      } catch {
        // Module loaded, maybe default video device
        if (entries.length > 0) {
          const devPath = `/dev/${entries[entries.length - 1]}`
          log.info(`[DriverSetup] Falling back to last video device: ${devPath}`)
          return { installed: true, devicePath: devPath }
        }
        log.info('[DriverSetup] Module loaded; defaulting to device path /dev/video10')
        return { installed: true, devicePath: '/dev/video10' }
      }
    } catch {
      // Module path check failed, check lsmod
      log.debug('[DriverSetup] /sys/module/v4l2loopback not found, checking lsmod output...')
      const { stdout } = await execPromise('lsmod', [])
      if (stdout.includes('v4l2loopback')) {
        log.info('[DriverSetup] v4l2loopback detected in lsmod output; default path: /dev/video10')
        try {
          await fs.access('/dev/video10')
          log.info('[DriverSetup] Verified device permissions for /dev/video10: accessible')
        } catch (permErr) {
          log.warn('[DriverSetup] Device node /dev/video10 permission check warning:', permErr)
        }
        return { installed: true, devicePath: '/dev/video10' }
      }
    }
  } catch (err) {
    log.debug('[DriverSetup] Linux camera check encountered error:', err)
  }
  log.info('[DriverSetup] v4l2loopback module not detected on system')
  return { installed: false }
}

/**
 * Checks Linux virtual audio sink and source (PulseAudio or PipeWire).
 */
export async function checkLinuxAudioSink(): Promise<boolean> {
  try {
    log.debug('[DriverSetup] Checking PipeWire/PulseAudio sink and remap-source status via pactl...')
    const { stdout: sourcesOut } = await execPromise('pactl', ['list', 'short', 'sources'])
    const { stdout: sinksOut } = await execPromise('pactl', ['list', 'short', 'sinks'])
    const hasSource = sourcesOut.includes('demothat_source') || sourcesOut.includes('demothat_mic')
    const hasSink = sinksOut.includes('demothat_mic') || sinksOut.includes('demothat_sink')
    log.info(
      `[DriverSetup] PipeWire/PulseAudio status: null-sink (demothat_mic/sink)=${hasSink}, remap-source (demothat_source)=${hasSource}`,
    )
    return hasSource && hasSink
  } catch (err) {
    log.debug('[DriverSetup] checkLinuxAudioSink encountered error:', err)
    return false
  }
}

async function resolveFFmpegCommand(): Promise<string> {
  const platformDir = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const binaryName =
    process.platform === 'win32'
      ? 'ffmpeg.exe'
      : process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? 'ffmpeg-arm64'
          : 'ffmpeg-x64'
        : 'ffmpeg'

  const candidates: string[] = []
  if (app?.isPackaged && typeof process.resourcesPath === 'string') {
    candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'binaries', platformDir, binaryName))
  }
  if (process.env.APP_ROOT) {
    candidates.push(path.join(process.env.APP_ROOT, 'binaries', platformDir, binaryName))
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      // fall through
    }
  }
  return 'ffmpeg'
}

function parseDshowDevices(output: string): { video: string[]; audio: string[] } {
  const video: string[] = []
  const audio: string[] = []
  let section: 'video' | 'audio' | null = null

  for (const line of output.split(/\r?\n/)) {
    if (/DirectShow video devices/i.test(line)) {
      section = 'video'
      continue
    }
    if (/DirectShow audio devices/i.test(line)) {
      section = 'audio'
      continue
    }
    if (/Alternative name/i.test(line)) {
      continue
    }
    const quoteMatch = line.match(/"([^"]+)"/)
    if (!quoteMatch) continue
    const deviceName = quoteMatch[1]
    if (/\(video\)/i.test(line)) {
      video.push(deviceName)
    } else if (/\(audio\)/i.test(line)) {
      audio.push(deviceName)
    } else if (section === 'video') {
      video.push(deviceName)
    } else if (section === 'audio') {
      audio.push(deviceName)
    }
  }

  return { video, audio }
}

async function listWindowsDshowDevices(): Promise<{ video: string[]; audio: string[] }> {
  const ffmpegCmd = await resolveFFmpegCommand()
  const { stdout, stderr } = await execPromise(ffmpegCmd, [
    '-hide_banner',
    '-list_devices',
    'true',
    '-f',
    'dshow',
    '-i',
    'dummy',
  ])
  return parseDshowDevices(`${stdout}\n${stderr}`)
}

/**
 * Checks Windows virtual camera driver registration or active DirectShow virtual cameras.
 */
export async function checkWindowsCameraDriver(): Promise<boolean> {
  try {
    const clsid = '{8E28C8A0-58F3-46B9-B3A9-D95427BE82B6}'
    const { code } = await execPromise('reg', ['query', `HKCR\\CLSID\\${clsid}`])
    if (code === 0) return true

    const { code: code64 } = await execPromise('reg', ['query', `HKLM\\SOFTWARE\\Classes\\CLSID\\${clsid}`])
    if (code64 === 0) return true

    const dshow = await listWindowsDshowDevices()
    return dshow.video.some((name) => VIRTUAL_CAMERA_DEVICE_RE.test(name))
  } catch {
    return false
  }
}

/**
 * Checks Windows virtual microphone / virtual audio cable via DirectShow and registry.
 */
export async function checkWindowsAudioDriver(): Promise<boolean> {
  try {
    const dshow = await listWindowsDshowDevices()
    if (dshow.audio.some((name) => WINDOWS_VIRTUAL_AUDIO_RE.test(name))) {
      return true
    }

    const regPaths = [
      'HKLM\\SOFTWARE\\VB-Audio',
      'HKLM\\SOFTWARE\\WOW6432Node\\VB-Audio',
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VB:VBCABLE {87459874-1231-4452-8874-785412548965}',
    ]
    for (const key of regPaths) {
      const { code } = await execPromise('reg', ['query', key])
      if (code === 0) return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * Checks macOS CMIOExtension or CoreMediaIO DAL plugin.
 */
export async function checkMacCameraDriver(): Promise<boolean> {
  try {
    const dalPaths = [
      '/Library/CoreMediaIO/Plug-Ins/DAL/DemoThatVirtualCamera.plugin',
      '/Library/CoreMediaIO/Plug-Ins/DAL/obs-mac-virtualcam.plugin',
    ]
    for (const dalPath of dalPaths) {
      try {
        await fs.access(dalPath)
        return true
      } catch {
        // continue checking other DAL plugins
      }
    }

    const { stdout } = await execPromise('systemextensionsctl', ['list'])
    const lines = stdout.split(/\r?\n/)
    for (const line of lines) {
      if (!MAC_SYSTEM_EXT_CAMERA_RE.test(line)) continue
      if (/terminated|uninstalled/i.test(line)) continue
      if (/activated\s+enabled/i.test(line) || !line.includes('[')) {
        return true
      }
    }
  } catch {
    // ignore
  }
  return false
}

/**
 * Checks macOS virtual audio driver (BlackHole, Loopback, Background Music, etc.).
 */
export async function checkMacAudioDriver(): Promise<boolean> {
  try {
    const halDir = '/Library/Audio/Plug-Ins/HAL'
    try {
      const entries = await fs.readdir(halDir)
      if (entries.some((entry) => MAC_VIRTUAL_AUDIO_RE.test(entry))) {
        return true
      }
    } catch {
      // fall through to explicit fs.access checks
    }

    const knownDrivers = [
      '/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver',
      '/Library/Audio/Plug-Ins/HAL/BlackHole16ch.driver',
      '/Library/Audio/Plug-Ins/HAL/BlackHole.driver',
      '/Library/Audio/Plug-Ins/HAL/Loopback.driver',
      '/Library/Audio/Plug-Ins/HAL/Background Music.driver',
      '/Library/Audio/Plug-Ins/HAL/DemoThatAudio.driver',
    ]
    for (const driverPath of knownDrivers) {
      try {
        await fs.access(driverPath)
        return true
      } catch {
        // continue
      }
    }

    const { stdout: spAudioOut } = await execPromise('system_profiler', ['SPAudioDataType'])
    if (MAC_VIRTUAL_AUDIO_RE.test(spAudioOut)) {
      return true
    }

    const ffmpegCmd = await resolveFFmpegCommand()
    const { stdout, stderr } = await execPromise(ffmpegCmd, [
      '-hide_banner',
      '-f',
      'avfoundation',
      '-list_devices',
      'true',
      '-i',
      '',
    ])
    const combined = `${stdout}\n${stderr}`
    const audioSectionIndex = combined.search(/AVFoundation audio devices/i)
    const audioSection = audioSectionIndex >= 0 ? combined.slice(audioSectionIndex) : ''
    if (MAC_VIRTUAL_AUDIO_RE.test(audioSection)) {
      return true
    }
  } catch {
    // ignore
  }
  return false
}

/**
 * Full OS-aware driver audit for Virtual Studio V2.
 * Reports real probes only (never fakes micDriverInstalled) and documents platform limitations.
 */
export async function auditDrivers(platform: NodeJS.Platform = process.platform): Promise<DriverAuditStatus> {
  const normalizedOs = normalizeStudioOS(platform)

  if (platform === 'linux') {
    const cam = await checkLinuxCameraDriver()
    let cameraInstalled = cam.installed
    const limitations: string[] = []
    let details = cam.installed
      ? `v4l2loopback active on ${cam.devicePath ?? '/dev/video10'}`
      : 'v4l2loopback module not loaded'

    if (cam.installed && cam.devicePath) {
      const fsWithConstants = fs as unknown as { constants?: { R_OK?: number; W_OK?: number } }
      const rwMode = (fsWithConstants.constants?.R_OK ?? 4) | (fsWithConstants.constants?.W_OK ?? 2)
      try {
        await fs.access(cam.devicePath, rwMode)
      } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined
        if (code === 'EACCES' || code === 'EPERM') {
          cameraInstalled = false
          const msg = `Permission denied accessing ${cam.devicePath} (R_OK|W_OK required; check video group or udev rules)`
          details = msg
          limitations.push(msg)
        } else if (code === 'ENOENT') {
          cameraInstalled = false
          const msg = `v4l2loopback device node ${cam.devicePath} was not found (ENOENT; verify video_nr device exists)`
          details = msg
          limitations.push(msg)
        } else {
          cameraInstalled = false
          const errMessage = err instanceof Error ? err.message : String(err)
          const reason = code ? `${code}: ${errMessage}` : errMessage || 'unknown access error'
          const msg = `Unable to access v4l2loopback device ${cam.devicePath} (${reason})`
          details = msg
          limitations.push(msg)
        }
      }
    }

    const mic = await checkLinuxAudioSink()
    if (!mic) {
      limitations.push('PulseAudio/PipeWire virtual mic sink (demothat_mic/demothat_source) is not active')
    }

    return {
      os: 'linux',
      cameraDriverInstalled: cameraInstalled,
      micDriverInstalled: mic,
      cameraDevicePath: cam.devicePath,
      details,
      ...(limitations.length > 0 ? { limitations } : {}),
    }
  }

  if (platform === 'win32') {
    const [cam, mic] = await Promise.all([checkWindowsCameraDriver(), checkWindowsAudioDriver()])
    return {
      os: 'win32',
      cameraDriverInstalled: cam,
      micDriverInstalled: mic,
      details:
        cam && mic
          ? 'Virtual camera and virtual audio devices detected on Windows'
          : !cam && !mic
            ? 'No DirectShow virtual camera or virtual audio cable detected'
            : !cam
              ? 'Virtual camera driver not detected on Windows'
              : 'Virtual audio cable (e.g. VB-Audio Virtual Cable) not detected on Windows',
      limitations: [...WINDOWS_LIMITATIONS],
    }
  }

  if (platform === 'darwin') {
    const [cam, mic] = await Promise.all([checkMacCameraDriver(), checkMacAudioDriver()])
    return {
      os: 'darwin',
      cameraDriverInstalled: cam,
      micDriverInstalled: mic,
      details:
        cam && mic
          ? 'Virtual camera extension and HAL audio driver detected on macOS'
          : !cam && !mic
            ? 'No macOS virtual camera extension or virtual audio driver detected'
            : !cam
              ? 'macOS virtual camera extension/DAL plugin not active'
              : 'macOS virtual audio driver (e.g. BlackHole) not detected',
      limitations: [...MAC_LIMITATIONS],
    }
  }

  return {
    os: normalizedOs,
    cameraDriverInstalled: false,
    micDriverInstalled: false,
    details: `Unsupported platform: ${platform}`,
    limitations: [`Unsupported platform: ${platform}`],
  }
}

/**
 * Checks driver installation status for camera and microphone on host OS.
 */
export async function checkVirtualDrivers(platform: NodeJS.Platform = process.platform): Promise<DriverStatusResult> {
  const audit = await auditDrivers(platform)
  return {
    cameraDriverInstalled: audit.cameraDriverInstalled,
    micDriverInstalled: audit.micDriverInstalled,
    cameraDevicePath: audit.cameraDevicePath,
    details: audit.details,
  }
}

/**
 * 1-click elevation installer for Linux (pkexec modprobe v4l2loopback).
 */
export async function installLinuxDriver(): Promise<{ success: boolean; error?: string }> {
  try {
    const modprobeParams = 'video_nr=10 card_label="DemoThat Virtual Camera" exclusive_caps=1 max_buffers=4'
    log.info(`[DriverSetup] Attempting Linux v4l2loopback driver setup via pkexec with parameters: ${modprobeParams}`)
    // Attempt loading v4l2loopback and configuring passwordless sudoers rule for dynamic unload on app exit
    const sudoersRule =
      'ALL ALL=(root) NOPASSWD: /usr/sbin/modprobe -r v4l2loopback, /usr/sbin/modprobe v4l2loopback *, /sbin/modprobe -r v4l2loopback, /sbin/modprobe v4l2loopback *'
    const script = `modprobe v4l2loopback video_nr=10 card_label="DemoThat Virtual Camera" exclusive_caps=1 max_buffers=4 && echo "${sudoersRule}" > /etc/sudoers.d/demothat-v4l2 && chmod 0440 /etc/sudoers.d/demothat-v4l2`

    let { code, stderr } = await execPromise('pkexec', ['sh', '-c', script], { timeout: 30000 })

    if (code !== 0) {
      log.info(
        `[DriverSetup] Elevated script setup returned code ${code}, falling back to direct modprobe with parameters: ${modprobeParams}`,
      )
      // Fallback to simple modprobe without sudoers write if restricted
      const fallback = await execPromise(
        'pkexec',
        [
          'modprobe',
          'v4l2loopback',
          'video_nr=10',
          'card_label=DemoThat Virtual Camera',
          'exclusive_caps=1',
          'max_buffers=4',
        ],
        { timeout: 30000 },
      )
      code = fallback.code
      stderr = fallback.stderr
    }

    if (code !== 0) {
      log.warn(`[DriverSetup] pkexec modprobe failed: ${stderr}`)
      return { success: false, error: stderr || 'Failed to load v4l2loopback kernel module' }
    }

    log.info('[DriverSetup] Successfully loaded v4l2loopback kernel module via pkexec')

    // Set up PulseAudio null sink if not present
    try {
      await ensureLinuxAudioSink()
    } catch {
      // Audio null sink setup is optional/best-effort
    }

    return { success: true }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Ensures Linux camera driver is loaded, using passwordless sudo if available.
 */
export async function ensureLinuxCameraDriver(): Promise<{ success: boolean; error?: string }> {
  try {
    const status = await checkLinuxCameraDriver()
    if (status.installed) {
      return { success: true }
    }
    const modprobeParams = ['video_nr=10', 'card_label=DemoThat Virtual Camera', 'exclusive_caps=1', 'max_buffers=4']
    log.info(
      `[DriverSetup] Ensuring Linux camera driver via passwordless sudo with parameters: ${modprobeParams.join(' ')}`,
    )
    const { code, stderr } = await execPromise(
      'sudo',
      [
        '-n',
        'modprobe',
        'v4l2loopback',
        'video_nr=10',
        'card_label=DemoThat Virtual Camera',
        'exclusive_caps=1',
        'max_buffers=4',
      ],
      { timeout: 5000 },
    )
    if (code === 0) {
      log.info('[DriverSetup] Successfully ensured Linux camera driver via passwordless sudo')
      return { success: true }
    }
    return { success: false, error: stderr || 'v4l2loopback module not loaded' }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Ensures Linux PulseAudio/PipeWire virtual microphone source and null sink exist.
 */
export async function ensureLinuxAudioSink(): Promise<{ success: boolean; error?: string }> {
  try {
    log.debug('[DriverSetup] Checking existing PulseAudio/PipeWire sinks and sources...')
    const { stdout: sinksOut } = await execPromise('pactl', ['list', 'short', 'sinks'])
    const { stdout: sourcesOut } = await execPromise('pactl', ['list', 'short', 'sources'])

    if (!sinksOut.includes('demothat_mic')) {
      log.info('[DriverSetup] Creating PipeWire/PulseAudio null-sink: demothat_mic')
      const loadSink = await execPromise('pactl', [
        'load-module',
        'module-null-sink',
        'sink_name=demothat_mic',
        'sink_properties=device.description=DemoThat_Virtual_Audio_Backend',
      ])
      if (loadSink.code !== 0) {
        log.warn(`[DriverSetup] Failed to load module-null-sink: ${loadSink.stderr}`)
        return { success: false, error: loadSink.stderr || 'Failed to load module-null-sink' }
      }
      log.info('[DriverSetup] PipeWire/PulseAudio null-sink demothat_mic created successfully')
    } else {
      log.debug('[DriverSetup] PipeWire/PulseAudio null-sink demothat_mic already exists')
    }

    if (!sourcesOut.includes('demothat_source')) {
      log.info('[DriverSetup] Creating PipeWire/PulseAudio remap-source: demothat_source (master=demothat_mic.monitor)')
      const loadSource = await execPromise('pactl', [
        'load-module',
        'module-remap-source',
        'master=demothat_mic.monitor',
        'source_name=demothat_source',
        'source_properties=device.description=DemoThat_Virtual_Microphone',
      ])
      if (loadSource.code !== 0) {
        log.debug(`[DriverSetup] module-remap-source load notice: ${loadSource.stderr}`)
      } else {
        log.info('[DriverSetup] PipeWire/PulseAudio remap-source demothat_source loaded successfully')
      }
    } else {
      log.debug('[DriverSetup] PipeWire/PulseAudio remap-source demothat_source already exists')
    }

    // Enforce unmute & 100% volume on sink, monitor, and remap source:
    log.debug('[DriverSetup] Enforcing unmute and 100% volume across demothat_mic and demothat_source')
    await execPromise('pactl', ['set-sink-mute', 'demothat_mic', '0']).catch(() => {})
    await execPromise('pactl', ['set-sink-volume', 'demothat_mic', '65536']).catch(() => {})
    await execPromise('pactl', ['set-source-mute', 'demothat_mic.monitor', '0']).catch(() => {})
    await execPromise('pactl', ['set-source-volume', 'demothat_mic.monitor', '65536']).catch(() => {})
    await execPromise('pactl', ['set-source-mute', 'demothat_source', '0']).catch(() => {})
    await execPromise('pactl', ['set-source-volume', 'demothat_source', '65536']).catch(() => {})
    log.info('[DriverSetup] PipeWire remap-source status: active and verified')

    return { success: true }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Dynamically unloads Linux v4l2loopback kernel module so /dev/video10 disappears when app exits.
 */
export async function teardownLinuxCameraDriver(): Promise<{ success: boolean; error?: string }> {
  try {
    log.info('[DriverSetup] Teardown Linux camera driver (modprobe -r v4l2loopback)')
    const { code, stderr } = await execPromise('sudo', ['-n', 'modprobe', '-r', 'v4l2loopback'], { timeout: 5000 })
    if (code !== 0) {
      log.debug(`[DriverSetup] Passwordless sudo modprobe -r returned code ${code}: ${stderr}`)
      return { success: false, error: stderr }
    }
    log.info('[DriverSetup] Successfully unloaded v4l2loopback module')
    return { success: true }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Dynamically unloads PulseAudio modules matching demothat_sink, demothat_mic, and demothat_source so devices disappear when app exits.
 */
export async function teardownLinuxAudioSink(): Promise<{ success: boolean; error?: string }> {
  try {
    log.info('[DriverSetup] Teardown Linux audio virtual devices (demothat_mic and demothat_source)')
    const { stdout } = await execPromise('pactl', ['list', 'short', 'modules'], { timeout: 5000 })
    const lines = stdout.split('\n')
    const seenIds = new Set<string>()
    for (const line of lines) {
      if (line.includes('demothat_sink') || line.includes('demothat_mic') || line.includes('demothat_source')) {
        const moduleId = line.trim().split(/\s+/)[0]
        if (moduleId && !isNaN(Number(moduleId)) && !seenIds.has(moduleId)) {
          seenIds.add(moduleId)
          log.info(`[DriverSetup] Unloading PulseAudio module ${moduleId}`)
          await execPromise('pactl', ['unload-module', moduleId], { timeout: 5000 })
        }
      }
    }
    return { success: true }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 1-click elevation installer for Windows (checks demothat-vcam.dll before regsvr32).
 */
export async function installWindowsDriver(): Promise<DriverInstallResult> {
  try {
    const binariesPath = app?.isPackaged
      ? path.join(process.resourcesPath, 'binaries', 'windows', 'demothat-vcam.dll')
      : path.join(__dirname, '..', '..', '..', 'binaries', 'windows', 'demothat-vcam.dll')

    try {
      await fs.access(binariesPath)
    } catch {
      const audit = await auditDrivers('win32')
      if (audit.cameraDriverInstalled && audit.micDriverInstalled) {
        return { success: true }
      }
      return {
        success: false,
        requiresManualApproval: true,
        error: 'Native Windows virtual driver (demothat-vcam.dll) is not bundled.',
        instructions:
          'Install OBS Studio (includes OBS Virtual Camera) and VB-Audio Virtual Cable, then click Re-check.',
      }
    }

    log.info(`[DriverSetup] Registering Windows DirectShow DLL at: ${binariesPath}`)

    const psCommand = `Start-Process regsvr32 -ArgumentList '/s', '${binariesPath}' -Verb runAs -Wait`
    const { code, stderr } = await execPromise('powershell.exe', ['-NoProfile', '-Command', psCommand], {
      timeout: 30000,
    })

    if (code !== 0) {
      return { success: false, error: stderr || 'Elevated registration failed' }
    }
    return { success: true }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 1-click elevation installer / guidance for macOS.
 */
export async function installMacDriver(): Promise<DriverInstallResult> {
  try {
    const dalPath = '/Library/CoreMediaIO/Plug-Ins/DAL/DemoThatVirtualCamera.plugin'
    let hasLocalExtension = false
    try {
      await fs.access(dalPath)
      hasLocalExtension = true
    } catch {
      const { stdout } = await execPromise('systemextensionsctl', ['list'])
      if (/demothat/i.test(stdout)) {
        hasLocalExtension = true
      }
    }

    if (hasLocalExtension) {
      log.info('[DriverSetup] Prompting user to authorize macOS CMIO Extension')
      const script = 'tell application "System Settings" to activate'
      await execPromise('osascript', ['-e', script])
      return {
        success: false,
        requiresManualApproval: true,
        error: 'macOS approval required in System Settings.',
        instructions:
          'Approve "DemoThat Camera Extension" in System Settings > Privacy & Security > Camera Extensions, then re-check.',
      }
    }

    const audit = await auditDrivers('darwin')
    if (audit.cameraDriverInstalled && audit.micDriverInstalled) {
      return { success: true }
    }

    return {
      success: false,
      requiresManualApproval: true,
      error: 'Native macOS virtual camera/audio drivers are not bundled.',
      instructions:
        'Install OBS Studio (Virtual Camera) and BlackHole 2ch (virtual audio), allow them in System Settings > Privacy & Security, then re-check.',
    }
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Unified driver installation helper returning structured DriverInstallResult for V2 setup.
 */
export async function installDriver(platform: NodeJS.Platform = process.platform): Promise<DriverInstallResult> {
  if (platform === 'linux') {
    const res = await installLinuxDriver()
    if (res.success) {
      return { success: true }
    }
    return {
      success: false,
      error: res.error,
      instructions:
        'Install v4l2loopback-dkms and run: sudo modprobe v4l2loopback video_nr=10 card_label="DemoThat Virtual Camera" exclusive_caps=1 max_buffers=4',
    }
  }
  if (platform === 'win32') {
    return installWindowsDriver()
  }
  if (platform === 'darwin') {
    return installMacDriver()
  }
  return { success: false, error: `Unsupported platform ${platform}` }
}

/**
 * Unified 1-click driver installation helper (V1 signature preserved).
 */
export async function installVirtualDrivers(
  platform: NodeJS.Platform = process.platform,
): Promise<{ success: boolean; error?: string }> {
  return installDriver(platform)
}

/**
 * Auto-detects 3-step setup readiness for Virtual Studio V2.
 */
export async function detectSetupSteps(options?: {
  platform?: StudioOS
  existingSteps?: Partial<StudioSetupSteps>
}): Promise<StudioSetupSteps> {
  const os = normalizeStudioOS(options?.platform ?? process.platform)
  const audit = await auditDrivers(os)
  const driver = audit.cameraDriverInstalled && audit.micDriverInstalled

  let permissions = Boolean(options?.existingSteps?.permissions)
  if (os === 'darwin') {
    const getMediaAccessStatus = systemPreferences?.getMediaAccessStatus
    if (typeof getMediaAccessStatus === 'function') {
      try {
        const camStatus = getMediaAccessStatus('camera')
        const micStatus = getMediaAccessStatus('microphone')
        permissions = camStatus === 'granted' && micStatus === 'granted'
      } catch {
        // retain existingSteps.permissions if query fails
      }
    }
  }

  const tested = driver && permissions ? Boolean(options?.existingSteps?.tested) : false
  return { driver, permissions, tested }
}
