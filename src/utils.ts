import { GeneralError } from '@feathersjs/errors'

/** Plain Feathers service params with ordinary, readable data properties. */
export interface Params {
  /** Transport provider (rest, socketio, etc.) */
  provider?: string
  /** Authentication information */
  authentication?: unknown
  /** Authenticated user */
  user?: unknown
  /** Include the matching field in `$select`. Only `multi()` accepts `$sort`. Loads reject `$limit` and `$skip`. */
  query?: Record<string, unknown> | null
  [key: string]: unknown
}

/** Plain data that must match for calls to share a batch and cached results. */
export type CacheParams = Record<string, unknown>

/** Select cache params from the full service params. Returning `{}` ignores all param differences. */
export type CacheParamsFn = (params: Params) => CacheParams

const isObject = (obj: unknown): obj is Record<PropertyKey, unknown> => {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return false
  const prototype = Object.getPrototypeOf(obj)
  return prototype === Object.prototype || prototype === null
}

export const _ = {
  isObject,
  assign: <T extends object, U extends object>(target: T, source: U): T & U => {
    const result = { ...target } as Record<string, unknown>
    const values = source as Record<string, unknown>
    for (const key of Object.keys(source)) {
      if (values[key] !== undefined) {
        result[key] = values[key]
      }
    }
    return result as T & U
  },
  has: (source: object, keys: readonly PropertyKey[]): boolean => {
    return keys.some((key) => Object.prototype.hasOwnProperty.call(source, key))
  }
}

/**
 * Get a value from an object using dot notation path.
 * e.g., getByDotPath(obj, 'foo.bar.baz') returns obj.foo.bar.baz
 */
const getByDotPath = (obj: Record<string, unknown>, path: string): unknown => {
  const parts = path.split('.')
  let current: unknown = obj
  for (let i = 0; i < parts.length; i++) {
    if (current === null || current === undefined) {
      return undefined
    }
    current = (current as Record<string, unknown>)[parts[i]!]
  }
  return current
}

/**
 * Serialize JSON-compatible data with consistent plain-object key ordering.
 * @throws GeneralError if the serializer encounters a function.
 */
export const stableStringify = (object: unknown): string => {
  return JSON.stringify(object, (_key, value: unknown) => {
    if (typeof value === 'function') {
      throw new GeneralError(
        'Cannot stringify non JSON value. The object passed to stableStringify must be serializable.'
      )
    }

    if (_.isObject(value)) {
      const keys = Object.keys(value).sort()
      return Object.fromEntries(keys.map((key) => [key, value[key]]))
    }

    return value
  })
}

/** Compare lookup values using `String(id)`, so `7` and `'7'` share a cache entry. */
export const cacheKeyFn = (id: unknown): string => String(id)

/**
 * Keep the first original value for each string key, in input order.
 */
export const uniqueKeys = <T>(keys: readonly T[]): T[] => {
  const found = new Map<string, T>()

  for (let index = 0, length = keys.length; index < length; ++index) {
    const key = keys[index]!
    const cacheKey = cacheKeyFn(key)
    if (!found.has(cacheKey)) {
      found.set(cacheKey, key)
    }
  }

  return [...found.values()]
}

/** Object with indexable properties for result mapping */
export interface ResultWithId {
  [key: string]: unknown
}

/** Service result - either an array or paginated object with data */
export type ServiceResult<T> = T[] | { data: T[] }

/**
 * Map an array or paginated result to the requested keys in input order.
 * The last match wins. Missing keys use `defaultValue`, which defaults to `null`.
 */
export const uniqueResults = <T extends ResultWithId, K>(
  keys: readonly K[],
  result: ServiceResult<T>,
  key: string = 'id',
  defaultValue: T | null = null
): (T | null)[] => {
  const serviceResults = 'data' in result ? result.data : result
  const found = new Map<string, T>()
  const results: (T | null)[] = []

  for (let index = 0, length = serviceResults.length; index < length; ++index) {
    const item = serviceResults[index]!
    const value = getByDotPath(item, key)
    if (value === null || value === undefined) continue
    found.set(cacheKeyFn(value), item)
  }

  for (let index = 0, length = keys.length; index < length; ++index) {
    results.push(found.get(cacheKeyFn(keys[index])) ?? defaultValue)
  }

  return results
}

/**
 * Group matches by key. Groups follow input order and rows follow service response order.
 * Missing groups use `defaultValue`, which defaults to `null`.
 */
export const uniqueResultsMulti = <T extends ResultWithId, K>(
  keys: readonly K[],
  result: ServiceResult<T>,
  key: string = 'id',
  defaultValue: T[] | null = null
): (T[] | null)[] => {
  const serviceResults = 'data' in result ? result.data : result
  const found = new Map<string, T[]>()
  const results: (T[] | null)[] = []

  for (let index = 0, length = serviceResults.length; index < length; ++index) {
    const item = serviceResults[index]!
    const value = getByDotPath(item, key)
    if (value === null || value === undefined) continue
    const id = cacheKeyFn(value)
    const group = found.get(id)
    if (group) {
      group.push(item)
    } else {
      found.set(id, [item])
    }
  }

  for (let index = 0, length = keys.length; index < length; ++index) {
    results.push(found.get(cacheKeyFn(keys[index])) ?? defaultValue)
  }

  return results
}
