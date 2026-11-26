import { describe, expect, it } from 'vitest'
import {
  DEFAULT_FEATURE_FLAGS,
  FEATURE_FLAG_KEYS,
  FEATURE_FLAGS_SETTINGS_KEY,
  isFeatureEnabled,
  isFeatureFlagKey,
  mergeFeatureFlags,
  parseFeatureFlags,
  setFeatureFlagValue,
  type FeatureFlagKey,
  type FeatureFlags,
} from './feature-flags'

describe('feature-flags', () => {
  it('exposes frozen defaults with virtualStudioV2 disabled until M5 acceptance', () => {
    expect(FEATURE_FLAGS_SETTINGS_KEY).toBe('featureFlags')
    expect(FEATURE_FLAG_KEYS).toEqual(['virtualStudioV2'])
    expect(DEFAULT_FEATURE_FLAGS).toEqual({ virtualStudioV2: false })
    expect(Object.isFrozen(DEFAULT_FEATURE_FLAGS)).toBe(true)
  })

  it('validates feature flag keys strictly', () => {
    expect(isFeatureFlagKey('virtualStudioV2')).toBe(true)
    expect(isFeatureFlagKey('unknownFlag')).toBe(false)
    expect(isFeatureFlagKey('')).toBe(false)
    expect(isFeatureFlagKey(null)).toBe(false)
    expect(isFeatureFlagKey(undefined)).toBe(false)
    expect(isFeatureFlagKey(123)).toBe(false)
    expect(isFeatureFlagKey({})).toBe(false)
  })

  it('parses malformed, partial, and non-boolean values back to safe defaults', () => {
    expect(parseFeatureFlags(null)).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags(undefined)).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags('true')).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags(1)).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags(['virtualStudioV2'])).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags({ virtualStudioV2: 'true' })).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags({ virtualStudioV2: 1 })).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags({ virtualStudioV2: true, extra: 'ignored' })).toEqual({ virtualStudioV2: true })

    const parsed = parseFeatureFlags({ virtualStudioV2: true })
    expect(parsed).not.toBe(DEFAULT_FEATURE_FLAGS)
    expect(DEFAULT_FEATURE_FLAGS.virtualStudioV2).toBe(false)
  })

  it('merges base and override feature flags without mutating inputs', () => {
    const base: Partial<FeatureFlags> = { virtualStudioV2: true }
    const overrides: Partial<FeatureFlags> = { virtualStudioV2: false }

    expect(mergeFeatureFlags(undefined, undefined)).toEqual({ virtualStudioV2: false })
    expect(mergeFeatureFlags(base, null)).toEqual({ virtualStudioV2: true })
    expect(mergeFeatureFlags(base, overrides)).toEqual({ virtualStudioV2: false })
    expect(mergeFeatureFlags(base, { virtualStudioV2: undefined })).toEqual({ virtualStudioV2: true })
    expect(mergeFeatureFlags(base, [] as unknown as Partial<FeatureFlags>)).toEqual({ virtualStudioV2: true })
    expect(base.virtualStudioV2).toBe(true)
  })

  it('checks enabled state safely for nullish or partial flag objects', () => {
    expect(isFeatureEnabled(null, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled(undefined, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled({}, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled({ virtualStudioV2: true }, 'virtualStudioV2')).toBe(true)
    expect(isFeatureEnabled({ virtualStudioV2: false }, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled({ virtualStudioV2: 'yes' as unknown as boolean }, 'virtualStudioV2')).toBe(false)
  })

  it('sets a feature flag value immutably and ignores invalid keys', () => {
    const initial: FeatureFlags = { virtualStudioV2: false }
    const enabled = setFeatureFlagValue(initial, 'virtualStudioV2', true)

    expect(enabled).toEqual({ virtualStudioV2: true })
    expect(initial).toEqual({ virtualStudioV2: false })

    const unchanged = setFeatureFlagValue(enabled, 'invalidKey' as FeatureFlagKey, false)
    expect(unchanged).toEqual({ virtualStudioV2: true })
    expect(unchanged).not.toBe(enabled)
  })

  it('ignores inherited prototype properties in parseFeatureFlags, mergeFeatureFlags, and isFeatureEnabled', () => {
    const inherited = Object.create({ virtualStudioV2: true }) as Partial<FeatureFlags>

    expect(parseFeatureFlags(inherited)).toEqual({ virtualStudioV2: false })
    expect(mergeFeatureFlags(undefined, inherited)).toEqual({ virtualStudioV2: false })
    expect(mergeFeatureFlags(inherited, undefined)).toEqual({ virtualStudioV2: false })
    expect(isFeatureEnabled(inherited, 'virtualStudioV2')).toBe(false)
  })
})
