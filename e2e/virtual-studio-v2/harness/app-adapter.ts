import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createIsolatedEnv, type IsolatedTestEnv } from './env-isolation'

export const REPO_ROOT = path.resolve(__dirname, '../../..')

export type AppMilestone = 'M1' | 'M2' | 'M3' | 'M4'

export class MissingImplementationError extends Error {
  public readonly modulePath: string
  public readonly milestone: AppMilestone

  constructor(modulePath: string, milestone: AppMilestone) {
    super(`Required ${milestone} implementation module is missing: "${modulePath}"`)
    this.name = 'MissingImplementationError'
    this.modulePath = modulePath
    this.milestone = milestone
  }
}

export const APP_MODULES = {
  M1: {
    featureFlags: 'shared/feature-flags.ts',
    studioTypes: 'shared/virtual-studio-types.ts',
    studioUtils: 'shared/virtual-studio-utils.ts',
    tokensCss: 'src/styles/tokens.css',
    indexCss: 'src/index.css',
    morphSurface: 'src/lib/morph-surface.ts',
    rollingNumber: 'src/components/ui/rolling-number.tsx',
    disclosure: 'src/components/ui/disclosure.tsx',
    popover: 'src/components/ui/popover.tsx',
    progressFill: 'src/components/ui/progress-fill.tsx',
    confettiOverlay: 'src/components/ui/confetti-overlay.tsx',
    statusPill: 'src/components/ui/status-pill.tsx',
    timelineScrubber: 'src/components/editor/TimelineScrubber.tsx',
    flipReorder: 'src/hooks/useFlipReorder.ts',
    reducedMotion: 'src/hooks/useReducedMotion.ts',
  },
  M2: {
    studioStore: 'electron/main/features/virtual-studio/studio-store.ts',
    studioPipeline: 'electron/main/features/virtual-studio/studio-pipeline.ts',
    mediaIngest: 'electron/main/features/virtual-studio/media-ingest.ts',
    loopbackServer: 'electron/main/features/virtual-studio/loopback-preview-server.ts',
    driverSetup: 'electron/main/features/virtual-studio/driver-setup.ts',
    virtualCameraSink: 'electron/main/features/virtual-studio/virtual-camera-sink.ts',
    virtualAudioSink: 'electron/main/features/virtual-studio/virtual-audio-sink.ts',
    virtualStudioTray: 'electron/main/features/virtual-studio/virtual-studio-tray.ts',
    studioIpc: 'electron/main/ipc/handlers/virtual-studio.ts',
    recordingManager: 'electron/main/features/recording-manager.ts',
    projectFileCore: 'electron/main/lib/project-file-core.ts',
    projectFile: 'electron/main/features/project-file.ts',
    preload: 'electron/preload.ts',
  },
  M3: {
    studioV2Slice: 'src/store/slices/studioV2Slice.ts',
    editorTitlebar: 'src/components/editor/EditorTitlebar.tsx',
    editorPage: 'src/pages/EditorPage.tsx',
    recorderPage: 'src/pages/RecorderPage.tsx',
    settingsModal: 'src/components/settings/SettingsModal.tsx',
    studioWorkspace: 'src/features/virtual-studio/v2/StudioWorkspace.tsx',
    edRegistry: 'src/features/ed/actions/registry.ts',
    edSidebar: 'src/features/ed/sidebar/EdSidebar.tsx',
  },
  M4: {
    hudWindow: 'electron/main/windows/hud-window.ts',
    miniHudPage: 'src/pages/MiniHudPage.tsx',
    setupTray: 'src/features/virtual-studio/v2/setup/StudioSetupTray.tsx',
  },
} as const

export function moduleExists(relPath: string): boolean {
  return fs.existsSync(path.resolve(REPO_ROOT, relPath))
}

export async function importAppModule<T = Record<string, unknown>>(
  relPath: string,
  milestone: AppMilestone,
): Promise<T> {
  const absPath = path.resolve(REPO_ROOT, relPath)
  if (!fs.existsSync(absPath)) {
    throw new MissingImplementationError(relPath, milestone)
  }
  const mod = (await import(/* @vite-ignore */ absPath)) as T
  return mod
}

export function resolveElectronBinary(repoRoot = REPO_ROOT): string {
  const electronPkgDir = path.join(repoRoot, 'node_modules', 'electron')
  const pathTxt = path.join(electronPkgDir, 'path.txt')
  if (!fs.existsSync(pathTxt)) {
    throw new Error(`Electron binary path descriptor not found at "${pathTxt}"`)
  }
  const executableRel = fs.readFileSync(pathTxt, 'utf8').trim()
  const distDir = process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(electronPkgDir, 'dist')
  const binaryPath = path.join(distDir, executableRel)
  if (!fs.existsSync(binaryPath)) {
    throw new Error(`Electron binary not found at "${binaryPath}"`)
  }
  return binaryPath
}

export interface ElectronSmokeOptions {
  args?: string[]
  env?: IsolatedTestEnv
  envOverrides?: NodeJS.ProcessEnv
  timeoutMs?: number
  cwd?: string
}

export interface ElectronSmokeResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export async function spawnElectronHeadlessSmoke(options: ElectronSmokeOptions = {}): Promise<ElectronSmokeResult> {
  const binaryPath = resolveElectronBinary(REPO_ROOT)
  const ownsEnv = !options.env
  const sandbox = options.env ?? (await createIsolatedEnv('demothat-electron-smoke-'))
  const timeoutMs = options.timeoutMs ?? 8000

  const args = sandbox.getElectronLaunchArgs(options.args ?? ['--version'])
  const env = sandbox.getElectronLaunchEnv({
    DEMOTHAT_OZONE_PLATFORM: 'x11',
    ELECTRON_OZONE_PLATFORM_HINT: 'x11',
    DEMOTHAT_WAYLAND_RELAUNCHED: '1',
    ...(options.envOverrides ?? {}),
  })

  try {
    return await new Promise<ElectronSmokeResult>((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        cwd: options.cwd ?? REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let timedOut = false
      let settled = false

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        setTimeout(() => {
          if (!settled) child.kill('SIGKILL')
        }, 500)
      }, timeoutMs)

      child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })

      child.on('close', (exitCode, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
        })
      })
    })
  } finally {
    if (ownsEnv) {
      await sandbox.cleanup()
    }
  }
}
