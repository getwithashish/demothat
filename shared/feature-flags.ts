export interface FeatureFlags {
  virtualStudioV2: boolean
}

export type FeatureFlagKey = keyof FeatureFlags

export const FEATURE_FLAG_KEYS = ['virtualStudioV2'] as const satisfies readonly FeatureFlagKey[]

export const FEATURE_FLAGS_SETTINGS_KEY = 'featureFlags' as const

export const DEFAULT_FEATURE_FLAGS: Readonly<FeatureFlags> = Object.freeze({
  virtualStudioV2: false,
})

export function isFeatureFlagKey(value: unknown): value is FeatureFlagKey {
  return typeof value === 'string' && (FEATURE_FLAG_KEYS as readonly string[]).includes(value)
}

export function parseFeatureFlags(raw: unknown): FeatureFlags {
  const result: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return result
  }
  const record = raw as Record<string, unknown>
  for (const key of FEATURE_FLAG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key) && typeof record[key] === 'boolean') {
      result[key] = record[key]
    }
  }
  return result
}

export function mergeFeatureFlags(
  base?: Partial<FeatureFlags> | null,
  overrides?: Partial<FeatureFlags> | null,
): FeatureFlags {
  const merged = parseFeatureFlags(base)
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return merged
  }
  for (const key of FEATURE_FLAG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(overrides, key) && typeof overrides[key] === 'boolean') {
      merged[key] = overrides[key]
    }
  }
  return merged
}

export function isFeatureEnabled(flags: Partial<FeatureFlags> | null | undefined, key: FeatureFlagKey): boolean {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
    return DEFAULT_FEATURE_FLAGS[key]
  }
  if (!Object.prototype.hasOwnProperty.call(flags, key)) {
    return DEFAULT_FEATURE_FLAGS[key]
  }
  const value = flags[key]
  return typeof value === 'boolean' ? value : DEFAULT_FEATURE_FLAGS[key]
}

export function setFeatureFlagValue(flags: FeatureFlags, key: FeatureFlagKey, value: boolean): FeatureFlags {
  if (!isFeatureFlagKey(key)) {
    return { ...flags }
  }
  return {
    ...flags,
    [key]: Boolean(value),
  }
}
