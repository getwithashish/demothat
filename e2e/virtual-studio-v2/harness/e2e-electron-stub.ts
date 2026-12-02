import * as baseElectron from '../../../electron/test/stubs/electron'

export const app = {
  ...baseElectron.app,
  getName: () => 'demothat',
  setName: (_name: string) => {},
  isReady: () => true,
  requestSingleInstanceLock: () => true,
  getLoginItemSettings: () => ({ openAtLogin: false }),
}

export const ipcMain = baseElectron.ipcMain
export const BrowserWindow = baseElectron.BrowserWindow
export const nativeTheme = baseElectron.nativeTheme
export const Tray = baseElectron.Tray
export const Menu = baseElectron.Menu
export const dialog = {
  ...baseElectron.dialog,
  showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
}
export const screen = baseElectron.screen
export const systemPreferences = baseElectron.systemPreferences
export const nativeImage = baseElectron.nativeImage
export const safeStorage = baseElectron.safeStorage
export const session = baseElectron.session

export const contextBridge = {
  exposeInMainWorld: (apiKey: string, api: unknown) => {
    if (typeof globalThis !== 'undefined') {
      const g = globalThis as unknown as { window?: Record<string, unknown> }
      if (g.window && typeof g.window === 'object') {
        g.window[apiKey] = api
      }
    }
  },
}

export const ipcRenderer = {
  invoke: async (_channel: string, ..._args: unknown[]) => undefined,
  send: (_channel: string, ..._args: unknown[]) => {},
  on: (_channel: string, _listener: (...args: unknown[]) => void) => ipcRenderer,
  once: (_channel: string, _listener: (...args: unknown[]) => void) => ipcRenderer,
  removeListener: (_channel: string, _listener: (...args: unknown[]) => void) => ipcRenderer,
  off: (_channel: string, _listener: (...args: unknown[]) => void) => ipcRenderer,
  removeAllListeners: (_channel?: string) => ipcRenderer,
}

export const globalShortcut = {
  register: () => true,
  unregister: () => {},
  unregisterAll: () => {},
  isRegistered: () => false,
}

export const desktopCapturer = {
  getSources: async () => [],
}

export const shell = {
  openExternal: async () => {},
  showItemInFolder: () => {},
  openPath: async () => '',
}

export const protocol = {
  handle: () => {},
  registerSchemesAsPrivileged: () => {},
}

export const net = {
  fetch: async () => new Response(),
}

const defaultExport = {
  app,
  ipcMain,
  BrowserWindow,
  nativeTheme,
  Tray,
  Menu,
  dialog,
  screen,
  systemPreferences,
  nativeImage,
  safeStorage,
  session,
  contextBridge,
  ipcRenderer,
  globalShortcut,
  desktopCapturer,
  shell,
  protocol,
  net,
}

export default defaultExport
