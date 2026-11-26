import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AV_SYNC_OFFSET_MS,
  DEFAULT_VIRTUAL_STUDIO_RESOLUTION,
  MAX_AV_SYNC_OFFSET_MS,
  MIN_AV_SYNC_OFFSET_MS,
  type PlaylistItem,
  type Recording,
  type StudioClockSnapshot,
  type StudioPlaybackState,
  type StudioState,
} from './virtual-studio-types'
import {
  canGoLive,
  clampAvSyncMs,
  clampVolume,
  createDefaultStudioState,
  derivePlaylistItemStatus,
  formatStudioTime,
  getSetupCompletedCount,
  interpolateClockMs,
  isMicEffectivelyLive,
  isStudioLive,
  isStudioSetupComplete,
  normalizeStudioOS,
} from './virtual-studio-utils'

function makeRecording(overrides: Partial<Recording> & { id: string; name: string }): Recording {
  return {
    filePath: `/videos/${overrides.id}.mp4`,
    durationMs: 42_000,
    hasAudio: true,
    thumbnailPath: `/thumbs/${overrides.id}.jpg`,
    createdAt: 1_700_000_000_000,
    ...overrides,
  }
}

describe('virtual-studio-utils', () => {
  it('normalizes OS values cleanly with linux fallback', () => {
    expect(normalizeStudioOS('linux')).toBe('linux')
    expect(normalizeStudioOS('win32')).toBe('win32')
    expect(normalizeStudioOS('darwin')).toBe('darwin')
    expect(normalizeStudioOS('freebsd')).toBe('linux')
    expect(normalizeStudioOS(undefined)).toBe('linux')
  })

  it('creates default studio state matching R2 schema and non-auto-live guarantees', () => {
    const state = createDefaultStudioState('darwin')

    expect(state.recordings).toEqual([])
    expect(state.playlist).toEqual([])
    expect(state.idleSource).toEqual({ type: 'webcam' })
    expect(state.playback).toEqual({
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: [],
    })
    expect(state.output).toEqual({
      cameraOn: false,
      micOn: false,
      monitor: true,
      mirror: false,
      avSyncMs: DEFAULT_AV_SYNC_OFFSET_MS,
      content: 'raw',
      resolution: { ...DEFAULT_VIRTUAL_STUDIO_RESOLUTION },
      webcamDeviceId: null,
      micDeviceId: null,
      clipVolume: 1,
      micVolume: 1,
    })
    expect(state.output.resolution).not.toBe(DEFAULT_VIRTUAL_STUDIO_RESOLUTION)
    expect(state.setup).toEqual({
      steps: { driver: false, permissions: false, tested: false },
      skipped: false,
      os: 'darwin',
    })
    expect(state.ui).toEqual({ mode: 'edit', hudExpanded: false })
  })

  it('clamps A/V sync offset and normalized volume safely', () => {
    expect(clampAvSyncMs(0)).toBe(0)
    expect(clampAvSyncMs(123.6)).toBe(124)
    expect(clampAvSyncMs(MIN_AV_SYNC_OFFSET_MS - 500)).toBe(MIN_AV_SYNC_OFFSET_MS)
    expect(clampAvSyncMs(MAX_AV_SYNC_OFFSET_MS + 500)).toBe(MAX_AV_SYNC_OFFSET_MS)
    expect(clampAvSyncMs(Number.NaN)).toBe(DEFAULT_AV_SYNC_OFFSET_MS)
    expect(clampAvSyncMs(Infinity)).toBe(DEFAULT_AV_SYNC_OFFSET_MS)

    expect(clampVolume(0.45)).toBe(0.45)
    expect(clampVolume(-0.2)).toBe(0)
    expect(clampVolume(1.5)).toBe(1)
    expect(clampVolume(Number.NaN, 0.7)).toBe(0.7)
    expect(clampVolume(Number.NaN, 2)).toBe(1)
  })

  it('formats studio timestamps as M:SS and H:MM:SS for 1h+ durations', () => {
    expect(formatStudioTime(0)).toBe('0:00')
    expect(formatStudioTime(-5000)).toBe('0:00')
    expect(formatStudioTime(Number.NaN)).toBe('0:00')
    expect(formatStudioTime(9_000)).toBe('0:09')
    expect(formatStudioTime(12_400)).toBe('0:12')
    expect(formatStudioTime(42_000)).toBe('0:42')
    expect(formatStudioTime(725_000)).toBe('12:05')
    expect(formatStudioTime(3_599_000)).toBe('59:59')
    expect(formatStudioTime(3_600_000)).toBe('1:00:00')
    expect(formatStudioTime(3_661_000)).toBe('1:01:01')
  })

  it('interpolates playback clock snapshots across playing, paused, idle, zero-rate, and bounds', () => {
    const playingClock: StudioClockSnapshot = {
      currentId: 'rec-1',
      status: 'playing',
      positionMs: 12_000,
      capturedAtMonotonicMs: 1_000,
      playbackRate: 1,
    }

    expect(interpolateClockMs(playingClock, 1_500, 42_000)).toBe(12_500)
    expect(interpolateClockMs(playingClock, 500, 42_000)).toBe(12_000)
    expect(interpolateClockMs(playingClock, 50_000, 42_000)).toBe(42_000)
    expect(interpolateClockMs({ ...playingClock, playbackRate: 2 }, 2_000, 42_000)).toBe(14_000)
    expect(interpolateClockMs({ ...playingClock, playbackRate: 0 }, 2_000, 42_000)).toBe(12_000)
    expect(interpolateClockMs({ ...playingClock, playbackRate: -1 }, 2_000, 42_000)).toBe(13_000)
    expect(interpolateClockMs({ ...playingClock, playbackRate: Number.NaN }, 2_000, 42_000)).toBe(13_000)

    const pausedClock: StudioClockSnapshot = {
      ...playingClock,
      status: 'paused',
    }
    expect(interpolateClockMs(pausedClock, 10_000, 42_000)).toBe(12_000)

    const idleClock: StudioClockSnapshot = {
      currentId: null,
      status: 'idle',
      positionMs: 0,
      capturedAtMonotonicMs: 1_000,
      playbackRate: 1,
    }
    expect(interpolateClockMs(idleClock, 10_000)).toBe(0)
  })

  it('derives playlist item statuses for all lifecycle states', () => {
    const r1 = makeRecording({ id: 'r1', name: 'Intro', durationMs: 30_000 })
    const r2 = makeRecording({ id: 'r2', name: 'Product Tour', durationMs: 42_000 })
    const r3 = makeRecording({ id: 'r3', name: 'Missing Clip', missing: true })
    const r4 = makeRecording({ id: 'r4', name: 'Pricing Demo', durationMs: 25_000 })
    const r5 = makeRecording({ id: 'r5', name: 'Outro', durationMs: 15_000 })

    const recordingsById = new Map<string, Recording>([
      [r1.id, r1],
      [r2.id, r2],
      [r3.id, r3],
      [r4.id, r4],
      [r5.id, r5],
    ])

    const playlist: PlaylistItem[] = [
      { recordingId: 'r1', loop: false },
      { recordingId: 'r2', loop: false },
      { recordingId: 'r3', loop: false },
      { recordingId: 'r4', loop: false },
      { recordingId: 'r5', loop: false },
    ]

    const playingPlayback: StudioPlaybackState = {
      currentId: 'r2',
      positionMs: 12_000,
      status: 'playing',
      playedIds: ['r1'],
    }

    expect(
      derivePlaylistItemStatus({
        item: playlist[0],
        index: 0,
        playlist,
        recordingsById,
        playback: playingPlayback,
      }),
    ).toEqual({ kind: 'played', label: 'Played' })

    expect(
      derivePlaylistItemStatus({
        item: playlist[1],
        index: 1,
        playlist,
        recordingsById,
        playback: playingPlayback,
      }),
    ).toEqual({ kind: 'on-air', label: 'On air' })

    expect(
      derivePlaylistItemStatus({
        item: playlist[2],
        index: 2,
        playlist,
        recordingsById,
        playback: playingPlayback,
      }),
    ).toEqual({ kind: 'missing', label: 'File missing' })

    // r3 is missing, so r4 is Up next with countdown 42s - 12s = 30s
    expect(
      derivePlaylistItemStatus({
        item: playlist[3],
        index: 3,
        playlist,
        recordingsById,
        playback: playingPlayback,
      }),
    ).toEqual({
      kind: 'up-next',
      label: 'Up next · in 0:30',
      startsInMs: 30_000,
    })

    // r5 follows r4
    expect(
      derivePlaylistItemStatus({
        item: playlist[4],
        index: 4,
        playlist,
        recordingsById,
        playback: playingPlayback,
      }),
    ).toEqual({
      kind: 'queued',
      label: 'After Pricing Demo',
      afterName: 'Pricing Demo',
    })

    // Looping current item changes Up next label to "Plays when you skip"
    const loopingPlaylist = playlist.map((item, idx) => (idx === 1 ? { ...item, loop: true } : item))
    expect(
      derivePlaylistItemStatus({
        item: loopingPlaylist[3],
        index: 3,
        playlist: loopingPlaylist,
        recordingsById,
        playback: { ...playingPlayback, status: 'paused' },
      }),
    ).toEqual({
      kind: 'up-next',
      label: 'Up next · Plays when you skip',
    })

    // Paused current card shows Paused
    expect(
      derivePlaylistItemStatus({
        item: loopingPlaylist[1],
        index: 1,
        playlist: loopingPlaylist,
        recordingsById,
        playback: { ...playingPlayback, status: 'paused' },
      }),
    ).toEqual({ kind: 'paused', label: 'Paused' })

    // Skipped-ahead unplayed earlier card shows Queued
    expect(
      derivePlaylistItemStatus({
        item: playlist[0],
        index: 0,
        playlist,
        recordingsById,
        playback: { currentId: 'r2', positionMs: 0, status: 'playing', playedIds: [] },
      }),
    ).toEqual({ kind: 'queued', label: 'Queued' })

    // Idle state shows Up next for first playable unplayed item, and After <prev> for later items
    const idlePlayback: StudioPlaybackState = {
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: [],
    }
    expect(
      derivePlaylistItemStatus({
        item: playlist[0],
        index: 0,
        playlist,
        recordingsById,
        playback: idlePlayback,
      }),
    ).toEqual({ kind: 'up-next', label: 'Up next' })
    expect(
      derivePlaylistItemStatus({
        item: playlist[1],
        index: 1,
        playlist,
        recordingsById,
        playback: idlePlayback,
      }),
    ).toEqual({ kind: 'queued', label: 'After Intro', afterName: 'Intro' })

    // Plain-object recordingsById must ignore Object.prototype keys like 'toString' / 'constructor'
    expect(
      derivePlaylistItemStatus({
        item: { recordingId: 'toString', loop: false },
        index: 0,
        playlist: [{ recordingId: 'toString', loop: false }],
        recordingsById: {},
        playback: idlePlayback,
      }),
    ).toEqual({ kind: 'missing', label: 'File missing' })

    // Non-finite positionMs keeps startsInMs strictly numeric
    expect(
      derivePlaylistItemStatus({
        item: playlist[3],
        index: 3,
        playlist,
        recordingsById,
        playback: playingPlayback,
        positionMs: Number.NaN,
      }),
    ).toEqual({
      kind: 'up-next',
      label: 'Up next · in 0:42',
      startsInMs: 42_000,
    })

    // Queued item directly following a missing item references the last playable previous item
    expect(
      derivePlaylistItemStatus({
        item: playlist[3],
        index: 3,
        playlist,
        recordingsById,
        playback: { currentId: 'r1', positionMs: 0, status: 'playing', playedIds: [] },
      }),
    ).toEqual({
      kind: 'queued',
      label: 'After Product Tour',
      afterName: 'Product Tour',
    })
  })

  it('computes setup progress, live capability, and mic-effectively-live rules accurately', () => {
    const state: StudioState = createDefaultStudioState('linux')

    expect(getSetupCompletedCount(state.setup)).toBe(0)
    expect(isStudioSetupComplete(state.setup)).toBe(false)
    expect(canGoLive(state)).toBe(false)
    expect(isStudioLive(state)).toBe(false)
    expect(isMicEffectivelyLive(state)).toBe(false)

    state.setup.steps.driver = true
    state.setup.steps.permissions = true
    expect(getSetupCompletedCount(state.setup)).toBe(2)
    expect(isStudioSetupComplete(state.setup)).toBe(false)

    // Even if cameraOn & micOn were true, incomplete setup keeps studio/mic not live
    state.output.cameraOn = true
    state.output.micOn = true
    expect(isStudioLive(state)).toBe(false)
    expect(isMicEffectivelyLive(state)).toBe(false)

    state.setup.steps.tested = true
    expect(getSetupCompletedCount(state.setup)).toBe(3)
    expect(isStudioSetupComplete(state.setup)).toBe(true)
    expect(canGoLive(state)).toBe(true)
    expect(isStudioLive(state)).toBe(true)
    expect(isMicEffectivelyLive(state)).toBe(true)

    // Playing a recording mutes mic effectively
    state.playback.status = 'playing'
    state.playback.currentId = 'r1'
    expect(isMicEffectivelyLive(state)).toBe(false)

    // Pausing while webcam is idle source restores live mic
    state.playback.status = 'paused'
    expect(isMicEffectivelyLive(state)).toBe(true)

    // Recording idle source keeps mic NOT live even when paused/idle
    state.idleSource = { type: 'recording', recordingId: 'r2', muted: false }
    expect(isMicEffectivelyLive(state)).toBe(false)

    // Webcam idle source with micOn=false keeps mic NOT live
    state.idleSource = { type: 'webcam' }
    state.output.micOn = false
    expect(isMicEffectivelyLive(state)).toBe(false)
  })
})
