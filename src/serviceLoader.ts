import { GeneralError } from '@feathersjs/errors'
import DataLoader from 'dataloader'
import { cacheKeyFn, uniqueResults, uniqueResultsMulti, _ } from './utils.js'
import type { Application, Params as FeathersParams } from '@feathersjs/feathers'
import type { CacheParams, CacheParamsFn, Params, ResultWithId, ServiceResult } from './utils.js'

// Accept Feathers' declared fields without requiring a string index signature on service interfaces.
type LoadParams = Params | Partial<FeathersParams>

export type LoadMethod = 'load' | '_load'

/** Defaults can be set on the app or service and overridden for a single load. */
export interface LoadOptions {
  /** Field to query and match on returned records. Supports dot notation. */
  key?: string
  /** Maximum keys per batch. Use a positive integer or Infinity for no limit. */
  maxBatchSize?: number
  /**
   * Select the params used for batching and caching. Defaults to all params.
   * Each batch uses the full params of its first uncached lookup.
   * Keep every field that affects access, results, or transaction scope.
   */
  cacheParamsFn?: CacheParamsFn
}

export interface ServiceLoaderOptions extends LoadOptions {
  /** Feathers application that owns the service. */
  app: Pick<Application, 'service'>
  /** Path passed to `app.service()`. */
  serviceName: string
}

interface LoaderState {
  key: string
  multi: boolean
}

type FindMethod = (params: Params) => Promise<ServiceResult<ResultWithId>>
interface LoaderService {
  options?: { id?: string }
  find?: FindMethod
  _find?: FindMethod
}

interface SharedLoaderOptions extends Omit<LoadOptions, 'key'> {
  app: ServiceLoaderOptions['app']
  service: LoaderService
  getLoaderKey: (config: BatchConfig, params: CacheParams) => string
  loaders: Map<string, ReturnType<typeof createBatchLoader>>
}

interface BatchConfig extends LoaderState {
  method: LoadMethod
  maxBatchSize: number
}

interface MemoizedKey extends BatchConfig {
  loaderKey: string
  unchanged: () => boolean
}

const paginationFilters = ['$skip', '$limit']
const singleResultFilters = [...paginationFilters, '$sort']
const emptyParams = Object.freeze({})

let nextCacheParamsScope = 0

const enumerableKeys = (value: object): PropertyKey[] => {
  return Reflect.ownKeys(value).filter((key) => Object.prototype.propertyIsEnumerable.call(value, key))
}

const hasToJSON = (value: object): value is { toJSON(): unknown } =>
  'toJSON' in value && typeof value.toJSON === 'function'

const cloneParams = <T>(value: T, seen = new WeakMap<object, object>()): T => {
  if (value === null || typeof value !== 'object') return value
  const existing = seen.get(value)
  if (existing) return existing as T

  if (value instanceof Date) {
    const copy = new Date(value.getTime())
    seen.set(value, copy)
    return copy as T
  }

  if (!Array.isArray(value) && !_.isObject(value)) return value

  // Copy own fields first so even an own "__proto__" stays a data property.
  const copy = Array.isArray(value) ? value.slice() : { ...value }
  if (Object.getPrototypeOf(value) === null) Object.setPrototypeOf(copy, null)
  seen.set(value, copy)
  const fields = copy as Record<PropertyKey, unknown>
  for (const key of enumerableKeys(copy)) {
    fields[key] = cloneParams(fields[key], seen)
  }
  return copy as T
}

// DataLoader checks the cache synchronously before adding each missing key to a batch.
// Snapshot only the first miss, even when loadMany spans several batches.
class BatchCache extends Map<string, Promise<unknown>> {
  params?: Params
  private queued = 0
  private readonly snapshots: (Params | undefined)[] = []

  constructor(private readonly maxBatchSize: number) {
    super()
  }

  override get(key: string) {
    const cached = super.get(key)
    if (!cached) {
      if (this.queued % this.maxBatchSize === 0) this.snapshots.push(cloneParams(this.params))
      this.queued++
    }
    return cached
  }

  takeParams(size: number) {
    this.queued -= size
    return this.snapshots.shift()
  }
}

const createBatchLoader = (service: LoaderService, config: BatchConfig) => {
  const { key, maxBatchSize, multi, method } = config
  const serviceMethod = method === '_load' ? '_find' : 'find'
  const methodFn = service[serviceMethod]
  if (!methodFn) {
    throw new GeneralError(
      `Cannot create a loader for a service that does not have a ${serviceMethod} method.`
    )
  }
  const getResults = multi ? uniqueResultsMulti : uniqueResults
  const cacheMap = new BatchCache(maxBatchSize)
  const dataLoader = new DataLoader<unknown, unknown, string>(
    async (values: readonly unknown[]) => {
      // Consume the snapshot before calling the service, which can itself enqueue more loads.
      const batchParams = cacheMap.takeParams(values.length)
      const query = { ...batchParams?.query, [key]: { $in: [...values] } }
      const result = await methodFn.call(service, { ...batchParams, paginate: false, query })
      return getResults(values, result, key)
    },
    { maxBatchSize, cacheKeyFn, cacheMap }
  )

  return {
    key,
    dataLoader,
    load(value: unknown, params?: Params) {
      cacheMap.params = params
      try {
        return Array.isArray(value) ? dataLoader.loadMany(value) : dataLoader.load(value)
      } finally {
        cacheMap.params = undefined
      }
    }
  }
}

// Check the fields that produced a key without sorting or encoding them again.
// Record each object once, including shared and circular references.
const watchParams = (params: CacheParams) => {
  const seen = new Set<object>()
  const checks: Array<() => boolean> = []

  const watch = (value: unknown): boolean => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return true
    seen.add(value)
    // The parent checks opaque instances by reference. Dates and custom JSON
    // representations can change without replacing the instance.
    if (!Array.isArray(value) && !_.isObject(value)) return !hasToJSON(value)

    // Include array length so changes to trailing holes count.
    const keysOf = Array.isArray(value) ? Reflect.ownKeys : enumerableKeys
    const fields = value as Record<PropertyKey, unknown>
    const keys = keysOf(value)
    const values = keys.map((key) => fields[key])
    checks.push(() => {
      const current = keysOf(value)
      return (
        current.length === keys.length &&
        current.every((key, i) => key === keys[i] && Object.is(fields[key], values[i]))
      )
    })
    return values.every(watch)
  }

  return watch(params) ? () => checks.every((check) => check()) : undefined
}

// Encode values in a single pass. Type tags keep user data distinct from reference tokens
// and preserve differences that ordinary JSON loses, such as a missing field vs. undefined.
const createLoaderKeyFn = () => {
  const scope = nextCacheParamsScope++
  let nextId = 0
  const objects = new WeakMap<object, string>()
  const symbols = new Map<symbol, string>()
  const memo = new WeakMap<CacheParams, MemoizedKey | null>()

  const reference = (value: object | symbol): string => {
    let id = typeof value === 'symbol' ? symbols.get(value) : objects.get(value)
    if (id === undefined) {
      id = `${scope}:${nextId++}`
      if (typeof value === 'symbol') symbols.set(value, id)
      else objects.set(value, id)
    }
    return id
  }

  const encode = (value: unknown, ancestors: Set<object>, preserveOrder = false): unknown[] => {
    if (value === null) return ['null']
    if (value === undefined) return ['undefined']
    if (typeof value === 'symbol') return ['symbol', reference(value)]
    if (typeof value === 'number' || typeof value === 'bigint') {
      return [typeof value, Object.is(value, -0) ? '-0' : String(value)]
    }
    if (typeof value === 'string' || typeof value === 'boolean') return [typeof value, value]
    if (value instanceof Date) return ['date', String(value.getTime())]
    if (typeof value === 'function' || ancestors.has(value)) return ['reference', reference(value)]

    ancestors.add(value)
    try {
      if (Array.isArray(value)) {
        return [
          'array',
          Array.from({ length: value.length }, (_, index) => {
            if (!Object.hasOwn(value, index)) return ['hole']
            const item = value[index]
            return encode(item instanceof ServiceLoader ? undefined : item, ancestors)
          })
        ]
      }
      if (_.isObject(value)) {
        const entries = []
        for (const key of enumerableKeys(value)) {
          const item = value[key]
          if (item instanceof ServiceLoader) continue
          // The order of fields in a Feathers $sort defines their priority.
          entries.push([encode(key, ancestors), encode(item, ancestors, key === '$sort')])
        }
        if (!preserveOrder) {
          entries.sort(([a], [b]) => {
            const first = JSON.stringify(a)
            const second = JSON.stringify(b)
            return first < second ? -1 : first > second ? 1 : 0
          })
        }
        return ['object', entries]
      }

      if (hasToJSON(value)) {
        try {
          return encode(value.toJSON(), ancestors)
        } catch {
          // A failed custom serialization falls back to instance identity.
        }
      }
    } finally {
      ancestors.delete(value)
    }
    return ['reference', reference(value)]
  }

  return (config: BatchConfig, params: CacheParams) => {
    const { key, multi, method, maxBatchSize } = config
    const previous = memo.get(params)
    if (
      previous &&
      previous.key === key &&
      previous.multi === multi &&
      previous.method === method &&
      previous.maxBatchSize === maxBatchSize &&
      previous.unchanged()
    ) {
      return previous.loaderKey
    }

    const loaderKey = JSON.stringify([key, multi, method, maxBatchSize, encode(params, new Set())])
    if (params !== emptyParams) {
      // A selector often returns a fresh object. Only retain checks for reused references.
      const unchanged = previous === undefined ? undefined : watchParams(params)
      memo.set(params, unchanged ? { ...config, loaderKey, unchanged } : null)
    }
    return loaderKey
  }
}

/** Batch lookups for one Feathers service. Usually obtained from `loader.service(path)`. */
export class ServiceLoader {
  options: SharedLoaderOptions
  state: LoaderState

  constructor(options: ServiceLoaderOptions | ServiceLoader, state?: Partial<LoaderState>) {
    if (options instanceof ServiceLoader) {
      this.options = options.options
      this.state = _.assign(options.state, state || {})
      return
    }

    const { app, serviceName, key, maxBatchSize, cacheParamsFn } = options
    const service = app.service(serviceName) as LoaderService

    this.state = _.assign({ key: key ?? (service.options?.id || 'id'), multi: false }, state || {})

    this.options = {
      app,
      service,
      cacheParamsFn,
      getLoaderKey: createLoaderKeyFn(),
      maxBatchSize,
      loaders: new Map()
    }
  }

  private async exec(
    method: LoadMethod,
    value: unknown,
    params?: Params,
    options: LoadOptions = {}
  ): Promise<unknown> {
    const { service, getLoaderKey, loaders, maxBatchSize: defaultBatchSize = Infinity } = this.options
    const {
      key = this.state.key,
      maxBatchSize = defaultBatchSize,
      cacheParamsFn = this.options.cacheParamsFn
    } = options
    const query = params?.query
    if (query) {
      const filters = this.state.multi ? paginationFilters : singleResultFilters
      if (_.has(query, filters)) {
        throw new GeneralError(`Loader load methods cannot contain ${filters.join(', ')} in the query`)
      }
      if (Object.hasOwn(query, key)) {
        throw new GeneralError(
          `Loader query cannot contain a top-level "${key}" filter. ${method}() sets it with $in.`
        )
      }
    }

    const isArray = Array.isArray(value)
    if (isArray && value.length === 0) return []

    if (maxBatchSize !== Infinity && (!Number.isInteger(maxBatchSize) || maxBatchSize < 1)) {
      throw new TypeError('maxBatchSize must be a positive integer or Infinity')
    }

    const config = { key, multi: this.state.multi, method, maxBatchSize }
    const selected = cacheParamsFn?.(params ?? {}) ?? params ?? emptyParams
    const loaderKey = getLoaderKey(config, selected)
    let loader = loaders.get(loaderKey)
    if (!loader) {
      loader = createBatchLoader(service, config)
      loaders.set(loaderKey, loader)
    }

    return loader.load(value, params)
  }

  /**
   * Batch lookups through `find()` with hooks. A single key resolves to a record
   * (a group with `multi()`) or `null`. Arrays preserve input order and duplicates.
   * A service failure rejects a single load or puts an Error at each affected array position.
   *
   * @param value One key or an array of keys. Avoid null, undefined, and array holes.
   * @param params Feathers params. Reserve the top-level matching field for the loader's `$in`
   *   condition and include it in any `query.$select`.
   * @param options Override `key`, `maxBatchSize`, or `cacheParamsFn` for this call.
   * @example
   * const author = await users.load(7, params)
   * const byEmail = await users.load('ada@example.org', params, { key: 'email' })
   */
  load(value: unknown, params?: LoadParams, options?: LoadOptions): Promise<unknown> {
    return this.exec('load', value, params, options)
  }

  /**
   * Like `load()`, but calls `_find()` directly and uses a separate cache.
   * This bypasses service hooks, including any access checks implemented there.
   */
  _load(value: unknown, params?: LoadParams, options?: LoadOptions): Promise<unknown> {
    return this.exec('_load', value, params, options)
  }

  /** Return a new handle that matches a field such as `email` or `metadata.ownerId`. */
  key(key: string): this {
    const Loader = this.constructor as typeof ServiceLoader
    return new Loader(this, { ...this.state, key }) as this
  }

  /**
   * Return a new handle that collects every match per key in service response order.
   * Use `query.$sort` to order the rows within each group. A missing group resolves to `null`.
   * @example
   * const thread = (await comments.key('postId').multi().load(101, params)) ?? []
   */
  multi(): this {
    const Loader = this.constructor as typeof ServiceLoader
    return new Loader(this, { ...this.state, multi: true }) as this
  }

  /**
   * Clear cached hits and misses for the current field across all params, methods, and groups.
   * Pass one value or an array. Omit the argument to clear all fields for this service.
   * Returns this handle immediately. Pending calls can still finish.
   * @example
   * const fresh = await users.clear(7).load(7, params)
   * users.clear([7, 8])
   * users.key('email').clear('ada@example.org')
   */
  clear(value?: unknown): this {
    const { loaders } = this.options
    if (value === undefined) {
      loaders.clear()
      this.options.getLoaderKey = createLoaderKeyFn()
      return this
    }

    const values = Array.isArray(value) ? value : [value]
    if (values.length === 0) return this

    for (const { key, dataLoader } of loaders.values()) {
      if (key !== this.state.key) continue
      for (const item of values) dataLoader.clear(item)
    }
    return this
  }
}
