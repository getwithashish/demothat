// Contains utility functions for the main process.

import log from 'electron-log/main'
import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import { exportDimensions, type ResolutionKey } from '../../../shared/export-resolutions'

export function getBinaryPath(name: string): string {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'

  if (app.isPackaged) {
    const binaryPath = path.join(process.resourcesPath, 'app.asar.unpacked', 'binaries', platform, name)
    log.info(`[Production] Using bundled binary at: ${binaryPath}`)
    return binaryPath
  } else {
    const binaryPath = path.join(process.env.APP_ROOT!, 'binaries', platform, name)
    log.info(`[Development] Using local binary at: ${binaryPath}`)
    return binaryPath
  }
}

export function getFFmpegPath(): string {
  const name = 'ffmpeg'
  let resolved: string

  if (process.platform === 'darwin') {
    const arch = process.arch // Will be 'arm64' for Apple Silicon or 'x64' for Intel
    const archSpecificName = arch === 'arm64' ? `${name}-arm64` : `${name}-x64`
    log.info(`[FFmpeg] Selecting macOS binary for ${arch} architecture: ${archSpecificName}`)
    resolved = getBinaryPath(archSpecificName)
  } else if (process.platform === 'win32') {
    resolved = getBinaryPath(`${name}.exe`)
  } else {
    // Default for Linux
    resolved = getBinaryPath(name)
  }

  if (!app.isPackaged && !fsSync.existsSync(resolved)) {
    return name
  }
  return resolved
}

export async function ensureDirectoryExists(dirPath: string) {
  try {
    await fs.mkdir(dirPath, { recursive: true })
  } catch (error) {
    log.error('Error creating directory:', error)
    throw error
  }
}

export function getLinuxDE(): 'GNOME' | 'KDE' | 'XFCE' | 'Unknown' {
  const de = process.env.XDG_CURRENT_DESKTOP?.toUpperCase()
  if (de?.includes('GNOME') || de?.includes('UNITY')) return 'GNOME'
  if (de?.includes('KDE') || de?.includes('PLASMA')) return 'KDE'
  if (de?.includes('XFCE')) return 'XFCE'
  log.warn(`[Main] Unknown or unsupported desktop environment: ${de}`)
  return 'Unknown'
}

export function calculateExportDimensions(
  resolutionKey: ResolutionKey,
  aspectRatio: string,
): { width: number; height: number } {
  return exportDimensions(resolutionKey, aspectRatio)
}
