import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '../../..')

const ENV_KEYS = [
  'APP_ROOT',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TMPDIR',
  'ELECTRON_STORE_NAME',
] as const

export type ElectronPathName = 'userData' | 'home' | 'temp' | 'appData' | 'desktop' | 'documents' | 'logs'

export interface ElectronAppLike {
  getPath: (name: ElectronPathName) => string
  getName?: () => string
}

export interface IsolatedTestEnv {
  rootDir: string
  userDataDir: string
  homeDir: string
  demothatDir: string
  projectDir: string
  xdgConfigDir: string
  xdgDataDir: string
  xdgCacheDir: string
  xdgStateDir: string
  tmpDir: string
  applyProcessEnv: (repoRoot?: string) => () => void
  bindElectronAppStub: (appLike: ElectronAppLike) => () => void
  getElectronLaunchArgs: (extraArgs?: string[]) => string[]
  getElectronLaunchEnv: (overrides?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv
  cleanup: () => Promise<void>
}

export async function createIsolatedEnv(prefix = 'demothat-vs2-e2e-'): Promise<IsolatedTestEnv> {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  const userDataDir = path.join(rootDir, 'userData')
  const homeDir = path.join(rootDir, 'home')
  const demothatDir = path.join(homeDir, '.demothat')
  const projectDir = path.join(rootDir, 'projects')
  const xdgConfigDir = path.join(rootDir, 'xdg-config')
  const xdgDataDir = path.join(rootDir, 'xdg-data')
  const xdgCacheDir = path.join(rootDir, 'xdg-cache')
  const xdgStateDir = path.join(rootDir, 'xdg-state')
  const tmpDir = path.join(rootDir, 'tmp')

  await Promise.all([
    fsp.mkdir(userDataDir, { recursive: true }),
    fsp.mkdir(demothatDir, { recursive: true }),
    fsp.mkdir(path.join(homeDir, 'Desktop'), { recursive: true }),
    fsp.mkdir(path.join(homeDir, 'Documents'), { recursive: true }),
    fsp.mkdir(projectDir, { recursive: true }),
    fsp.mkdir(xdgConfigDir, { recursive: true }),
    fsp.mkdir(xdgDataDir, { recursive: true }),
    fsp.mkdir(xdgCacheDir, { recursive: true }),
    fsp.mkdir(xdgStateDir, { recursive: true }),
    fsp.mkdir(tmpDir, { recursive: true }),
  ])

  const restoreCallbacks: Array<() => void> = []

  const buildIsolatedEnvValues = (repoRoot = REPO_ROOT): Record<(typeof ENV_KEYS)[number], string> => ({
    APP_ROOT: repoRoot,
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfigDir,
    XDG_DATA_HOME: xdgDataDir,
    XDG_CACHE_HOME: xdgCacheDir,
    XDG_STATE_HOME: xdgStateDir,
    APPDATA: xdgConfigDir,
    LOCALAPPDATA: xdgDataDir,
    TMPDIR: tmpDir,
    ELECTRON_STORE_NAME: 'config-e2e',
  })

  const applyProcessEnv = (repoRoot = REPO_ROOT): (() => void) => {
    const previous = new Map<string, string | undefined>()
    for (const key of ENV_KEYS) {
      previous.set(key, process.env[key])
    }
    const nextValues = buildIsolatedEnvValues(repoRoot)
    for (const [key, val] of Object.entries(nextValues)) {
      process.env[key] = val
    }

    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      for (const [key, val] of previous.entries()) {
        if (val === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = val
        }
      }
    }
    restoreCallbacks.push(restore)
    return restore
  }

  const bindElectronAppStub = (appLike: ElectronAppLike): (() => void) => {
    const originalGetPath = appLike.getPath
    const originalGetName = appLike.getName
    if (!appLike.getName) {
      appLike.getName = () => 'demothat'
    }
    appLike.getPath = (name: ElectronPathName): string => {
      switch (name) {
        case 'userData':
          return userDataDir
        case 'home':
          return homeDir
        case 'temp':
          return tmpDir
        case 'appData':
          return xdgConfigDir
        case 'desktop':
          return path.join(homeDir, 'Desktop')
        case 'documents':
          return path.join(homeDir, 'Documents')
        case 'logs':
          return path.join(userDataDir, 'logs')
        default:
          return path.join(userDataDir, name)
      }
    }

    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      appLike.getPath = originalGetPath
      if (originalGetName === undefined) {
        delete appLike.getName
      } else {
        appLike.getName = originalGetName
      }
    }
    restoreCallbacks.push(restore)
    return restore
  }

  const getElectronLaunchArgs = (extraArgs: string[] = []): string[] => [
    '--no-sandbox',
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
  ]

  const getElectronLaunchEnv = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    ...buildIsolatedEnvValues(REPO_ROOT),
    ...overrides,
  })

  const cleanup = async (): Promise<void> => {
    while (restoreCallbacks.length > 0) {
      const fn = restoreCallbacks.pop()
      fn?.()
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fsp.rm(rootDir, { recursive: true, force: true })
        return
      } catch (err) {
        if (attempt === 2) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'ENOENT') return
          throw err
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }

  return {
    rootDir,
    userDataDir,
    homeDir,
    demothatDir,
    projectDir,
    xdgConfigDir,
    xdgDataDir,
    xdgCacheDir,
    xdgStateDir,
    tmpDir,
    applyProcessEnv,
    bindElectronAppStub,
    getElectronLaunchArgs,
    getElectronLaunchEnv,
    cleanup,
  }
}
