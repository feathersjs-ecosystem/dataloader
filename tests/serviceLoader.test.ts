import { assert, describe, it, beforeEach, expect, vi } from 'vitest'
import { AppLoader, ServiceLoader } from '../src/index.js'
import type { CacheParamsFn, LoadOptions } from '../src/index.js'
import type { ServiceLoaderOptions } from '../src/serviceLoader.js'
import type { Params, ResultWithId } from '../src/utils.js'
import { makeApp } from './utils.js'

interface BatchParams extends Params {
  query: Record<string, { $in: unknown[] }>
}
interface TestRecord extends ResultWithId {
  id: number
  label: string
  group: string
  body: string
}
const mockApp = (service: object): ServiceLoaderOptions['app'] => {
  return { service: () => service } as unknown as ServiceLoaderOptions['app']
}

const createDefaultCacheParamsFn = () => {
  const loader = new ServiceLoader({ app: mockApp({}), serviceName: 'posts' })
  return (params: Params) =>
    loader.options.getLoaderKey({ ...loader.state, method: 'load', maxBatchSize: Infinity }, params)
}

describe('serviceLoader.test', () => {
  const app = makeApp()

  it('does not expose the legacy get and find methods', () => {
    const serviceLoader = new ServiceLoader({ app, serviceName: 'posts' })
    for (const method of ['get', '_get', 'find', '_find']) {
      assert.notProperty(serviceLoader, method)
    }
  })

  it.each(['load', '_load'] as const)('batches omitted and empty params through %s', async (method) => {
    const calls: Params[] = []
    const find = async (params: BatchParams) => {
      calls.push(params)
      return params.query.id!.$in.map((id) => ({ id }))
    }
    const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })

    assert.deepEqual(await Promise.all([loader[method](1), loader[method](2, {})]), [{ id: 1 }, { id: 2 }])
    assert.deepEqual(calls, [{ paginate: false, query: { id: { $in: [1, 2] } } }])
  })

  it('reuses the resolved service when creating derived loaders', async () => {
    let lookups = 0
    const record = { uuid: 'user-1', email: 'reader@example.com' }
    const service = { options: { id: 'uuid' }, find: async () => [record] }
    const app = {
      service: () => {
        lookups++
        return service
      }
    } as unknown as ServiceLoaderOptions['app']
    const loader = new ServiceLoader({ app, serviceName: 'users' })

    assert.deepEqual(await loader.key('email').multi().load('reader@example.com'), [record])
    assert.deepEqual(await loader.load('user-1'), record)
    assert.equal(lookups, 1)
  })

  describe.each(['load', '_load'] as const)('%s with custom cache options', (method) => {
    it('skips cache setup and service calls for empty arrays', async () => {
      const find = vi.fn(async () => [])
      const cacheParamsFn = vi.fn((params: Params) => params)
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        cacheParamsFn
      })

      assert.deepEqual(await loader[method]([], { traceId: 1 }), [])
      assert.deepEqual(await loader.multi()[method]([], { traceId: 2 }), [])
      assert.equal(loader.options.loaders.size, 0)
      expect(cacheParamsFn).not.toHaveBeenCalled()
      expect(find).not.toHaveBeenCalled()
    })

    it.each([null, undefined])('uses full params when a JavaScript selector returns %s', async (value) => {
      const calls: BatchParams[] = []
      const find = async (params: BatchParams) => {
        calls.push(params)
        return params.query.id!.$in.map((id) => ({ id, tenant: params.tenant }))
      }
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        // @ts-expect-error Selectors must return an object.
        cacheParamsFn: () => value
      })

      const first = await loader[method](1, { tenant: 'a' })
      assert.strictEqual(await loader[method](1, { tenant: 'a' }), first)
      assert.deepEqual(await loader[method](1, { tenant: 'b' }), { id: 1, tenant: 'b' })
      assert.lengthOf(calls, 2)
    })

    it('batches arrays by the selected params and refreshes cached groups after clear()', async () => {
      const calls: BatchParams[] = []
      const find = async (params: BatchParams) => {
        calls.push(params)
        return params.query.group!.$in.map((group) => ({ group, tenant: params.tenant }))
      }
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        maxBatchSize: 1
      }).multi()
      const options: LoadOptions = {
        key: 'group',
        cacheParamsFn: ({ tenant }) => ({ tenant }),
        maxBatchSize: 2
      }
      const [first, other] = await Promise.all([
        loader[method]([1, '1', 1, 2, 3], { tenant: 'a' }, options),
        loader[method](1, { tenant: 'b' }, options)
      ])
      assert.deepEqual(
        first,
        [1, 1, 1, 2, 3].map((group) => [{ group, tenant: 'a' }])
      )
      assert.deepEqual(other, [{ group: 1, tenant: 'b' }])
      assert.deepEqual(
        calls.map((params) => params.query.group!.$in),
        [[1, 2], [3], [1]]
      )
      const cached = await loader[method](1, { tenant: 'b' }, options)
      assert.strictEqual(cached, other)
      const fresh = await loader.clear()[method](1, { tenant: 'b' }, options)
      assert.notStrictEqual(fresh, cached)
      assert.strictEqual(await loader[method](1, { tenant: 'b' }, options), fresh)
      assert.lengthOf(calls, 4)
    })

    it('takes fresh params from the first miss of each batch, including after clearing an ID', async () => {
      const calls: BatchParams[] = []
      const find = async (params: BatchParams) => {
        calls.push(params)
        return params.query.id!.$in.map((id) => ({ id }))
      }
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        cacheParamsFn: ({ tenant }) => ({ tenant })
      })
      const first = await loader[method](1, { tenant: 'a', trace: 'first' })
      const params = { tenant: 'a', trace: 'second', metadata: { label: 'original' } }
      const hit = loader[method](1, { tenant: 'a', trace: 'cached' })
      const pending = loader[method]([1, 2], params)
      const joined = loader[method](3, { tenant: 'a', trace: 'joined' })
      params.metadata.label = 'changed'

      assert.strictEqual(await hit, first)
      const results = (await pending) as unknown[]
      assert.strictEqual(results[0], first)
      await joined
      await loader.clear(1)[method](1, { tenant: 'a', trace: 'refreshed' })
      assert.deepEqual(
        calls.map(({ trace, query }) => [trace, query.id!.$in]),
        [
          ['first', [1]],
          ['second', [2, 3]],
          ['refreshed', [1]]
        ]
      )
      assert.deepEqual(calls[1]!.metadata, { label: 'original' })
      assert.equal(loader.options.loaders.size, 1)
    })

    it('uses independent params for batches split by maxBatchSize', async () => {
      const calls: unknown[] = []
      const find = async (params: BatchParams) => {
        const metadata = params.metadata as { label: string }
        const ids = params.query.group!.$in
        calls.push([metadata.label, ids])
        metadata.label = 'changed by service'
        return ids.map((group) => ({ group }))
      }
      const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })
      const groups = loader.key('group').multi()
      const options = { cacheParamsFn: () => ({}), maxBatchSize: 2 }

      await Promise.all([
        groups[method](1, { metadata: { label: 'A' } }, options),
        groups[method]([1, 2, 3, 4, 5], { metadata: { label: 'B' } }, options),
        groups[method](6, { metadata: { label: 'C' } }, options)
      ])
      assert.deepEqual(calls, [
        ['A', [1, 2]],
        ['B', [3, 4]],
        ['B', [5, 6]]
      ])
    })

    it('uses the default key function even when JavaScript passes a legacy override', async () => {
      const unsupported = () => {
        throw new Error('Legacy cacheKeyFn must not run')
      }
      const loader = new ServiceLoader({
        app: makeApp(),
        serviceName: 'posts',
        // @ts-expect-error The constructor no longer accepts a custom lookup key function.
        cacheKeyFn: unsupported
      })
      const post = await loader[method](1)
      assert.isNotNull(post)
      // @ts-expect-error Load options cannot override the lookup key function either.
      assert.strictEqual(await loader[method]('1', {}, { cacheKeyFn: unsupported }), post)
      assert.strictEqual(await loader[method](1), post)
      assert.equal(loader.options.loaders.size, 1)
    })

    it('rejects invalid batch sizes before creating or reusing the default cache', async () => {
      const find = vi.fn(async (params: BatchParams) => params.query.id!.$in.map((id) => ({ id })))
      const cacheParamsFn = vi.fn((params: Params) => params)
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        cacheParamsFn
      })

      await expect(loader[method]([1, 2], {}, { maxBatchSize: NaN })).rejects.toThrow(/maxBatchSize/)
      assert.equal(loader.options.loaders.size, 0)
      expect(cacheParamsFn).not.toHaveBeenCalled()
      expect(find).not.toHaveBeenCalled()

      const first = await loader[method](1)
      for (const maxBatchSize of [NaN, -Infinity, 0, -1, 1.5]) {
        await expect(loader[method](1, {}, { maxBatchSize })).rejects.toThrow(/maxBatchSize/)
      }
      assert.strictEqual(await loader[method](1, {}, { maxBatchSize: Infinity }), first)
      assert.equal(loader.options.loaders.size, 1)
      expect(cacheParamsFn).toHaveBeenCalledTimes(2)
      expect(find).toHaveBeenCalledTimes(1)
    })

    it('isolates batch size overrides and reuses compatible settings', async () => {
      const calls: unknown[][] = []
      const find = async (params: BatchParams) => {
        const ids = params.query.id!.$in
        calls.push(ids)
        return ids.map((id) => ({ id }))
      }
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        maxBatchSize: 1
      })
      const limited = { maxBatchSize: 2 }
      await Promise.all([
        loader[method](1, {}, limited),
        loader[method](2, {}, { ...limited }),
        loader[method](3, {}, limited)
      ])
      await loader[method]([1, 2], {}, { maxBatchSize: undefined })
      await loader[method]([1, 2])
      await loader[method]([1, 2, 3], {}, limited)
      assert.deepEqual(calls, [[1, 2], [3], [1], [2]])
      assert.equal(loader.options.maxBatchSize, 1)
    })

    it('selects cache params independently of lookup keys without filtering the service params', async () => {
      const calls: BatchParams[] = []
      const find = async (params: BatchParams) => {
        calls.push(params)
        return params.query.id!.$in.map((id) => ({ id, tenant: params.tenant }))
      }
      const select: CacheParamsFn = ({ tenant, query }) => ({ tenant, query })
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'records',
        cacheParamsFn: select
      })
      const first = 1
      const second = 2
      let serialized = 0
      class Attachment {
        toJSON() {
          serialized++
          return 'large payload'
        }
      }
      const params = {
        tenant: 'a',
        query: { active: true },
        trace: 'first',
        callback: () => {},
        attachment: new Attachment()
      }
      const pending = loader[method](first, params)
      const other = loader[method](second, { ...params, trace: 'other', callback: () => {} })
      const result = await pending
      await other
      assert.lengthOf(calls, 1)
      assert.strictEqual(calls[0]!.callback, params.callback)
      assert.strictEqual(calls[0]!.attachment, params.attachment)
      assert.equal(calls[0]!.trace, 'first')
      assert.deepEqual(calls[0]!.query as Record<string, unknown>, {
        active: true,
        id: { $in: [first, second] }
      })
      assert.strictEqual(await loader[method](first, { ...params, trace: 'third' }), result)
      assert.deepEqual(await loader[method](first, { ...params, tenant: 'b' }), { id: first, tenant: 'b' })
      await loader[method](first, { ...params, query: { active: false } })
      assert.lengthOf(calls, 3)
      assert.equal(serialized, 0)
    })
  })

  describe('default cache params', () => {
    let calls: BatchParams[]
    let loaderApp: ServiceLoaderOptions['app']
    let serviceLoader: ServiceLoader

    beforeEach(() => {
      calls = []
      const service = {
        async find(params: BatchParams) {
          calls.push(params)
          return params.query.id!.$in.map((id) => ({ id, tenant: params.tenant }))
        }
      }
      loaderApp = mockApp(service)
      serviceLoader = new ServiceLoader({ app: loaderApp, serviceName: 'posts' })
    })

    it.each(['load', '_load'] as const)(
      'snapshots mutable params for %s before dispatch and later batches',
      async (method) => {
        const calls: Params[] = []
        const find = async (params: BatchParams) => {
          calls.push(params)
          return params.query.id!.$in.map((id) => ({ id }))
        }
        const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })
        const params = { provider: 'rest', query: { active: true, nested: { tags: ['initial'] } } }
        const pending = loader[method](1, params)
        params.provider = 'socketio'
        params.query.active = false
        params.query.nested.tags.push('changed')
        await pending

        await loader[method](2, { provider: 'rest', query: { active: true, nested: { tags: ['initial'] } } })
        assert.lengthOf(calls, 2)
        calls.forEach((params, index) => {
          assert.equal(params.provider, 'rest')
          assert.deepEqual(params.query, {
            active: true,
            nested: { tags: ['initial'] },
            id: { $in: [index + 1] }
          })
        })
        assert.equal(loader.options.loaders.size, 1)
      }
    )

    it('snapshots dates while preserving callbacks and opaque instances', async () => {
      class Transaction {}
      const transaction = new Transaction()
      const callback = () => {}
      const date = new Date('2020-01-01T00:00:00Z')
      const params = { query: { after: date }, adapter: { date, transaction, callback } }
      const pending = serviceLoader.load(1, params)
      date.setUTCFullYear(2030)
      await pending

      const after = calls[0]!.query.after as unknown as Date
      const adapter = calls[0]!.adapter as typeof params.adapter
      assert.notStrictEqual(after, date)
      assert.equal(after.toISOString(), '2020-01-01T00:00:00.000Z')
      assert.strictEqual(adapter.date, after)
      assert.strictEqual(adapter.transaction, transaction)
      assert.strictEqual(adapter.callback, callback)
    })

    it('clones cyclic plain params, shared objects, sparse arrays, symbols, and null prototypes', async () => {
      const shared = { value: 'original' }
      const symbol = Symbol('metadata')
      const metadata = Object.create(null) as Record<PropertyKey, unknown>
      const items = new Array<unknown>(3)
      items[1] = shared
      items[2] = metadata
      Object.assign(metadata, { first: shared, second: shared, self: metadata, items, [symbol]: shared })
      Object.defineProperty(metadata, '__proto__', { value: shared, enumerable: true })
      const pending = serviceLoader.load(1, { metadata })
      shared.value = 'changed'
      await pending

      const copy = calls[0]!.metadata as typeof metadata
      const copiedItems = copy.items as unknown[]
      assert.notStrictEqual(copy, metadata)
      assert.isNull(Object.getPrototypeOf(copy))
      assert.strictEqual(copy.self, copy)
      assert.strictEqual(copy.first, copy.second)
      assert.strictEqual(copy[symbol], copy.first)
      assert.strictEqual(copy.__proto__, copy.first)
      assert.deepEqual(copy.first, { value: 'original' })
      assert.lengthOf(copiedItems, 3)
      assert.isFalse(Object.hasOwn(copiedItems, 0))
      assert.strictEqual(copiedItems[1], copy.first)
      assert.strictEqual(copiedItems[2], copy)
      assert.strictEqual(metadata.self, metadata)
      assert.strictEqual(items[2], metadata)
    })

    it('snapshots an own __proto__ field without changing the object prototype', async () => {
      const metadata = JSON.parse('{"__proto__":{"label":"initial"}}')
      const pending = serviceLoader.load(1, { metadata })
      metadata.__proto__.label = 'changed'
      await pending
      const copy = calls[0]!.metadata as Record<string, unknown>
      assert.strictEqual(Object.getPrototypeOf(copy), Object.prototype)
      assert.isTrue(Object.hasOwn(copy, '__proto__'))
      assert.deepEqual(copy.__proto__, { label: 'initial' })
    })

    it('keeps service mutations separate from the saved params and the caller', async () => {
      const seen: unknown[] = []
      const find = async (params: BatchParams) => {
        const nested = params.query.nested as unknown as { tags: string[] }
        const adapter = params.adapter as { tenant: string }
        seen.push({ tags: [...nested.tags], tenant: adapter.tenant })
        nested.tags.push('changed by hook')
        adapter.tenant = 'changed by hook'
        return params.query.id!.$in.map((id) => ({ id }))
      }
      const loader = new ServiceLoader({ app: mockApp({ find }), serviceName: 'records' })
      const params = { query: { nested: { tags: ['initial'] } }, adapter: { tenant: 'initial' } }
      await loader.load(1, params)
      await loader.load(2, params)

      assert.deepEqual(seen, [
        { tags: ['initial'], tenant: 'initial' },
        { tags: ['initial'], tenant: 'initial' }
      ])
      assert.deepEqual(params, { query: { nested: { tags: ['initial'] } }, adapter: { tenant: 'initial' } })
      assert.equal(loader.options.loaders.size, 1)
    })

    it('batches equivalent queries while cloning plain data and preserving runtime references', async () => {
      const transaction: Record<string, unknown> = {}
      transaction.self = transaction
      const callback = () => {}
      const first = {
        query: { active: true, tenant: 1 },
        transaction,
        callback,
        loader: new AppLoader({ app: loaderApp })
      }
      const second = { ...first, query: { tenant: 1, active: true }, runtime: serviceLoader }

      const results = (await Promise.all([
        serviceLoader.load(1, first),
        serviceLoader.load(2, second)
      ])) as ResultWithId[]

      assert.deepEqual(
        results.map((result) => result.id),
        [1, 2]
      )
      assert.lengthOf(calls, 1)
      assert.deepEqual(calls[0]!.query.id!.$in, [1, 2])
      assert.notStrictEqual(calls[0]!.transaction, transaction)
      assert.strictEqual((calls[0]!.transaction as Record<string, unknown>).self, calls[0]!.transaction)
      assert.strictEqual(calls[0]!.callback, callback)
      assert.strictEqual(calls[0]!.loader, first.loader)
      assert.deepEqual(first.query, { active: true, tenant: 1 })
    })

    it('separates custom params while reusing results for identical references', async () => {
      const firstTransaction: Record<string, unknown> = {}
      firstTransaction.self = firstTransaction
      const secondTransaction: Record<string, unknown> = {}
      secondTransaction.self = secondTransaction
      const paramsList = [
        { tenant: 1 },
        { tenant: 2 },
        { callback: () => {} },
        { callback: () => {} },
        { transaction: firstTransaction },
        { transaction: secondTransaction },
        { token: Symbol('same') },
        { token: Symbol('same') }
      ]

      for (const params of paramsList) {
        const result = (await serviceLoader.load(1, params)) as ResultWithId
        const cached = await serviceLoader.load(1, { ...params, runtime: serviceLoader })
        assert.strictEqual(cached, result)
        assert.equal(result.tenant, params.tenant)
      }

      assert.lengthOf(calls, paramsList.length)
    })

    it('uses ordinary loader data and explicit query values in cache identity', async () => {
      const paramsList = [
        {},
        { query: undefined },
        { query: null },
        { query: {} },
        { loader: 1 },
        { loader: 2 }
      ]
      for (const params of paramsList) {
        const first = await serviceLoader.load(1, params)
        assert.strictEqual(await serviceLoader.load(1, { ...params, runtime: serviceLoader }), first)
      }

      assert.lengthOf(calls, paramsList.length)
      assert.equal(calls[4]!.loader, 1)
      assert.equal(calls[5]!.loader, 2)
    })

    it('keeps independent service loader caches isolated', async () => {
      const first = new ServiceLoader({ app: loaderApp, serviceName: 'posts' })
      const second = new ServiceLoader({ app: loaderApp, serviceName: 'posts' })
      const firstTransaction = new Map()
      const secondTransaction = new Map()

      assert.notStrictEqual(first.options.loaders, second.options.loaders)
      await first.load(1, { transaction: firstTransaction })
      await second.load(1, { transaction: secondTransaction })

      assert.lengthOf(calls, 2)
      assert.strictEqual(calls[0]!.transaction, firstTransaction)
      assert.strictEqual(calls[1]!.transaction, secondTransaction)

      first.clear()
      assert.equal(first.options.loaders.size, 0)
      assert.equal(second.options.loaders.size, 1)
      await second.load(1, { transaction: secondTransaction })
      assert.lengthOf(calls, 2)
    })

    it('ignores the removed cacheMap option', async () => {
      const cacheMap = new Map()
      // @ts-expect-error The removed JS option must not reach DataLoader.
      const configured = new ServiceLoader({ app: loaderApp, serviceName: 'posts', cacheMap })

      await configured.load(1)
      await configured.load(1)

      assert.notProperty(configured.options, 'cacheMap')
      assert.lengthOf(calls, 1)
      assert.equal(cacheMap.size, 0)
    })

    it('ignores the removed cache option when set to false', async () => {
      const configured = new ServiceLoader({
        app: loaderApp,
        serviceName: 'posts',
        // @ts-expect-error The removed JS option must not reach DataLoader.
        cache: false
      })

      const first = await configured.load(1)
      const results = (await configured.load([1, 2])) as unknown[]

      assert.notProperty(configured.options, 'cache')
      assert.strictEqual(results[0], first)
      assert.deepEqual(
        calls.map((params) => params.query.id!.$in),
        [[1], [2]]
      )
    })

    it('batches equivalent nested data while copying plain params and preserving callbacks', async () => {
      const callback = () => {}
      const first = {
        query: { active: true, nested: { callback } },
        adapter: { tenant: 1, options: [true, { callback }] }
      }
      const second = {
        adapter: { options: [true, { callback }], tenant: 1 },
        query: { nested: { callback }, active: true }
      }

      await Promise.all([serviceLoader.load(1, first), serviceLoader.load(2, second)])
      assert.lengthOf(calls, 1)
      assert.notStrictEqual(calls[0]!.adapter, first.adapter)
      assert.deepEqual(calls[0]!.adapter, first.adapter)
      assert.notStrictEqual<unknown>(calls[0]!.query.nested, first.query.nested)
      assert.deepEqual<unknown>(calls[0]!.query.nested, first.query.nested)
      assert.strictEqual(
        (calls[0]!.query.nested as unknown as { callback: typeof callback }).callback,
        callback
      )

      const cached = (await serviceLoader.load(1, second)) as ResultWithId
      assert.equal(cached.id, 1)
      assert.lengthOf(calls, 1)

      await serviceLoader.load(1, { ...second, adapter: { tenant: 2, options: [true, { callback }] } })
      await serviceLoader.load(1, {
        ...second,
        adapter: { tenant: 1, options: [true, { callback: () => {} }] }
      })
      await serviceLoader.load(1, { ...second, query: { active: true, nested: { callback: () => {} } } })
      assert.lengthOf(calls, 4)
    })

    it('keeps distinct primitive cache identities through service calls', async () => {
      const values = [
        undefined,
        null,
        NaN,
        Infinity,
        -Infinity,
        0,
        -0,
        BigInt(0),
        '0',
        Symbol('x'),
        Symbol('x')
      ]
      for (const value of values) {
        await serviceLoader.load(1, { value })
        await serviceLoader.load(1, { value })
      }
      assert.lengthOf(calls, values.length)
    })

    it('reuses the serialized key across equivalent handles and resets it on clear()', () => {
      const params = { query: { active: true }, tenant: 1 }
      const config = { ...serviceLoader.state, method: 'load', maxBatchSize: Infinity } as const
      const derived = serviceLoader.key('id')
      const key = () => derived.options.getLoaderKey(config, params)
      const initial = key()
      key()
      const stringify = vi.spyOn(JSON, 'stringify')
      try {
        const reused = serviceLoader.options.getLoaderKey({ ...config }, params)
        expect(stringify).not.toHaveBeenCalled()
        assert.equal(reused, initial)
        serviceLoader.clear()
        const refreshed = key()
        expect(stringify).toHaveBeenCalled()
        assert.equal(refreshed, initial)
      } finally {
        stringify.mockRestore()
      }
    })

    it.each(['load', '_load'] as const)(
      'rechecks the same params between pending %s calls',
      async (method) => {
        const find = async (params: BatchParams) => {
          calls.push(params)
          return params.query.id!.$in.map((id) => ({ id, tenant: params.tenant }))
        }
        const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'posts' })
        const params = { tenant: 'a', query: { nested: { tags: ['old'] } } }
        const first = loader[method](1, params)
        const second = loader[method](2, params)
        const repeated = loader[method](1, params)
        params.query.nested.tags[0] = 'new'
        const changed = loader[method](1, params)
        params.tenant = 'b'
        const another = loader[method](1, params)
        const [original, , cached, edited, other] = await Promise.all([
          first,
          second,
          repeated,
          changed,
          another
        ])
        assert.strictEqual(cached, original)
        assert.notStrictEqual(edited, original)
        assert.deepEqual(other, { id: 1, tenant: 'b' })
        assert.deepEqual(
          calls.map(({ tenant, query }) => [tenant, query.id!.$in, query.nested]),
          [
            ['a', [1, 2], { tags: ['old'] }],
            ['a', [1], { tags: ['new'] }],
            ['b', [1], { tags: ['new'] }]
          ]
        )
        params.tenant = 'a'
        params.query.nested.tags[0] = 'old'
        assert.strictEqual(await loader[method](1, params), original)
        assert.lengthOf(calls, 3)
      }
    )

    it('memoizes params with request loaders and transactions until a reference changes', () => {
      class Transaction {}
      const key = createDefaultCacheParamsFn()
      const params = {
        loader: new AppLoader({ app: loaderApp }),
        transaction: new Transaction(),
        callback: () => {}
      }
      const original = key(params)
      key(params)
      const stringify = vi.spyOn(JSON, 'stringify')
      try {
        const repeated = key(params)
        expect(stringify).not.toHaveBeenCalled()
        assert.equal(repeated, original)
      } finally {
        stringify.mockRestore()
      }

      params.transaction = new Transaction()
      const next = key(params)
      assert.notEqual(next, original)
      params.loader = new AppLoader({ app: loaderApp })
      const changedLoader = key(params)
      assert.notEqual(changedLoader, next)
      params.callback = () => {}
      assert.notEqual(key(params), changedLoader)
    })

    it('runs selectors on every call and checks mutations of a reused selection', async () => {
      const selection = { tenant: 'a' }
      const cacheParamsFn = vi.fn(() => selection)
      const params = { tenant: 'a' }
      const load = () => serviceLoader.load(1, params, { cacheParamsFn })
      const first = await load()
      await load()
      assert.strictEqual(await load(), first)
      params.tenant = selection.tenant = 'b'
      assert.deepEqual(await load(), { id: 1, tenant: 'b' })
      assert.equal(cacheParamsFn.mock.calls.length, 4)
      assert.lengthOf(calls, 2)
    })

    it('keeps the method, key, group mode and batch size separate for a reused params object', () => {
      const params = { tenant: 'a' }
      const config = { ...serviceLoader.state, method: 'load', maxBatchSize: Infinity } as const
      const { getLoaderKey } = serviceLoader.options
      const original = getLoaderKey(config, params)
      for (const override of [
        { method: '_load' },
        { key: 'email' },
        { multi: true },
        { maxBatchSize: 1 }
      ] as const) {
        assert.equal(getLoaderKey(config, params), original)
        assert.notEqual(getLoaderKey({ ...config, ...override }, params), original)
      }
    })

    it.each(['load', '_load'] as const)('allows a per-call cacheParamsFn override on %s', async (method) => {
      const find = async (params: BatchParams) => {
        calls.push(params)
        return params.query.id!.$in.map((id) => ({ id, tenant: params.tenant }))
      }
      const configured = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'posts',
        cacheParamsFn: ({ tenant, trace }) => ({ tenant, trace })
      }).multi()
      const byTenant: LoadOptions = { cacheParamsFn: ({ tenant }) => ({ tenant }) }
      const first = await configured[method](1, { tenant: 1, trace: 'first' }, byTenant)
      assert.strictEqual(await configured[method](1, { tenant: 1, trace: 'next' }, byTenant), first)
      assert.deepEqual(await configured[method](1, { tenant: 2 }, byTenant), [{ id: 1, tenant: 2 }])
      await configured[method](1, { tenant: 1, trace: 'first' })
      await configured[method](1, { tenant: 1, trace: 'next' })
      assert.lengthOf(calls, 4)
    })
  })

  it('respects maxBatchSize while ignoring removed batching and caching options', async () => {
    const calls: unknown[][] = []
    const find = async (params: BatchParams) => {
      const ids = params.query.id!.$in
      calls.push(ids)
      return ids.map((id) => ({ id }))
    }
    const unsupported = () => {
      throw new Error('Removed loader options must not run')
    }
    const serviceLoader = new ServiceLoader({
      app: mockApp({ find }),
      serviceName: 'posts',
      maxBatchSize: 2,
      // @ts-expect-error Disabling batching is no longer supported.
      batch: false,
      cache: false,
      batchScheduleFn: unsupported,
      name: 'ignored'
    })

    const results = await Promise.all([serviceLoader.load(1), serviceLoader.load(2), serviceLoader.load(3)])
    assert.deepEqual(results, [{ id: 1 }, { id: 2 }, { id: 3 }])
    assert.deepEqual(await serviceLoader.load([1, 2, 3]), results)
    assert.deepEqual(calls, [[1, 2], [3]])
  })

  it('works with load(id)', async () => {
    const serviceLoader = new ServiceLoader({
      app,
      serviceName: 'posts'
    })
    const defaultResult = await app.service('posts').get(1)
    const result = await serviceLoader.load(1)
    assert.deepEqual(result, defaultResult)
  })

  it('uses service.options.id as the default matching field', async () => {
    const record = { uuid: 'user-1' }
    const queries: unknown[] = []
    const loader = new ServiceLoader({
      app: mockApp({
        options: { id: 'uuid' },
        find: async (params: Params) => {
          queries.push(params.query)
          return [record]
        }
      }),
      serviceName: 'users'
    })

    assert.deepEqual(await loader.load('user-1'), record)
    assert.deepEqual(queries, [{ uuid: { $in: ['user-1'] } }])
  })

  it('uses a configured nested key ahead of the service ID and allows chained overrides', async () => {
    const record = { uuid: 'user-1', email: 'reader@example.com', profile: { externalId: 'external-1' } }
    const queries: unknown[] = []
    const find = async (params: Params) => {
      queries.push(params.query)
      return [record]
    }
    const loader = new ServiceLoader({
      app: mockApp({ options: { id: 'uuid' }, find, _find: find }),
      serviceName: 'users',
      key: 'profile.externalId'
    })

    assert.deepEqual(await loader.load('external-1'), record)
    assert.deepEqual(await loader.key('email').load('reader@example.com'), record)
    assert.deepEqual(await loader.multi().load('external-1'), [record])
    assert.deepEqual(await loader._load('external-1'), record)
    assert.deepEqual(await loader.load('external-1'), record)
    assert.deepEqual(queries, [
      { 'profile.externalId': { $in: ['external-1'] } },
      { email: { $in: ['reader@example.com'] } },
      { 'profile.externalId': { $in: ['external-1'] } },
      { 'profile.externalId': { $in: ['external-1'] } }
    ])
  })

  it('preserves input order, duplicates and missing positions without mutating the array', async () => {
    const loader = new ServiceLoader({ app, serviceName: 'posts' })
    const ids = Object.freeze([3, 999, 1, 3, 2])
    const [one, two, three] = await Promise.all([1, 2, 3].map((id) => app.service('posts').get(id)))
    for (const method of ['load', '_load'] as const) {
      const results = (await loader[method](ids)) as (ResultWithId | null)[]
      assert.deepEqual(results, [three, null, one, three, two])
      assert.strictEqual(results[0], results[3])
    }
  })

  it('shares cached records across arrays while respecting each input order', async () => {
    const records = [{ id: 2 }, { id: 10 }, { id: 1 }]
    const queries: Params[] = []
    const find = async (params: Params) => {
      queries.push(params)
      return records
    }
    const loader = new ServiceLoader({ app: mockApp({ find }), serviceName: 'records' })
    const results = (await loader.load([2, 10, 2, 1])) as ResultWithId[]

    assert.deepEqual(
      results.map((record) => record.id),
      [2, 10, 2, 1]
    )
    assert.deepEqual(queries[0]!.query, { id: { $in: [2, 10, 1] } })
    const repeated = (await loader.load([1, 2, 10, 2])) as ResultWithId[]
    assert.notStrictEqual(repeated, results)
    assert.deepEqual(repeated, [results[3], results[0], results[1], results[0]])
    assert.strictEqual(repeated[0], results[3])
    assert.lengthOf(queries, 1)
  })

  describe.each(['load', '_load'] as const)('%s lookup key types', (method) => {
    it('matches coerced results and shares cached records in either lookup order', async () => {
      for (const [requested, returned] of [
        [1, '1'],
        ['1', 1],
        [0, '0'],
        ['0', 0]
      ] as const) {
        const record = { id: returned }
        const queries: unknown[][] = []
        const find = async (params: BatchParams) => {
          queries.push(params.query.id!.$in)
          return [record]
        }
        const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })
        assert.strictEqual(await loader[method](requested), record)
        assert.strictEqual(await loader[method](returned), record)
        assert.deepEqual(queries, [[requested]])
      }
    })

    it('shares cached misses until clear when the service requires a numeric ID', async () => {
      const loader = new ServiceLoader({ app: makeApp(), serviceName: 'posts' })
      assert.isNull(await loader[method]('1'))
      assert.isNull(await loader[method](1))
      loader.clear()
      assert.equal(((await loader[method](1)) as ResultWithId).id, 1)
    })

    it('does not match "undefined" when $select omits the lookup field', async () => {
      const loader = new ServiceLoader({ app, serviceName: 'users' }).key('name')
      const params = { query: { $select: ['id'] } }
      const names = ['John', 'undefined']

      assert.deepEqual(await loader[method](names, params), [null, null])
      assert.deepEqual(await loader.multi()[method](names, params), [null, null])
    })

    it('sends the first original value per string key and maps every requested position', async () => {
      const one = { id: 1 }
      const two = { id: '2' }
      const queries: unknown[][] = []
      const find = async (params: BatchParams) => {
        queries.push(params.query.id!.$in)
        return [two, one]
      }
      const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })
      assert.deepEqual(await loader[method](['1', 1, 2, '2']), [one, one, two, two])
      assert.deepEqual(queries, [['1', 2]])
    })

    it('groups numeric and string relationship keys together in batches and cached results', async () => {
      const records = [
        { id: 1, group: 1 },
        { id: 2, group: '1' }
      ]
      const queries: unknown[][] = []
      const find = async (params: BatchParams) => {
        queries.push(params.query.group!.$in)
        return records
      }
      const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })
        .key('group')
        .multi()
      assert.deepEqual(await loader[method]([1, '1', 1]), [records, records, records])
      assert.deepEqual(await loader[method]('1'), records)
      assert.deepEqual(await loader[method](1), records)
      assert.deepEqual(queries, [[1]])
    })

    it('shares cached records between equivalent object IDs and their string form', async () => {
      class ObjectId {
        toString() {
          return '507f1f77bcf86cd799439011'
        }
      }
      const id = new ObjectId()
      const record = { id: new ObjectId() }
      for (const values of [
        [id, String(id)],
        [String(id), id]
      ]) {
        const queries: BatchParams[] = []
        const find = async (params: BatchParams) => {
          queries.push(params)
          return [record]
        }
        const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })
        for (const value of [...values, new ObjectId()]) {
          assert.strictEqual(await loader[method](value), record)
        }
        assert.lengthOf(queries, 1)
        assert.strictEqual(queries[0]!.query.id!.$in[0], values[0])
      }
    })
  })

  it('retains upstream dot notation support in keyed and multi loading', async () => {
    const records = [
      { id: 1, nested: { code: 'first', group: 'a' } },
      { id: 2, nested: { code: 'second', group: 'a' } },
      { id: 3, nested: { code: 'third', group: 'b' } }
    ]
    const find = async (params: Params) => {
      const [key, condition] = Object.entries(params.query!)[0]! as [string, { $in: unknown[] }]
      const field = key === 'nested.code' ? 'code' : 'group'
      return records.filter((record) => condition.$in.includes(record.nested[field]))
    }
    const loader = new ServiceLoader({ app: mockApp({ find, _find: find }), serviceName: 'records' })

    assert.deepEqual(await loader.key('nested.code').load(['third', 'first']), [records[2], records[0]])
    assert.deepEqual(await loader.key('nested.group').multi().load(['b', 'a']), [
      [records[2]],
      records.slice(0, 2)
    ])
    assert.deepEqual(await loader.multi().key('nested.group')._load('a'), records.slice(0, 2))
  })

  describe.each(['load', '_load'] as const)('%s query filters', (method) => {
    it('rejects top-level filters on the effective lookup field before caching or querying', async () => {
      const find = vi.fn(async () => [])
      const cacheParamsFn = vi.fn(() => ({}))
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'comments',
        cacheParamsFn
      })
      const byPost = loader.key('postId').multi()

      await expect(loader[method]([1, 2], { query: { id: { $in: [1] } } })).rejects.toThrow('"id"')
      await expect(byPost[method](1, { query: { postId: { $ne: 1 } } })).rejects.toThrow('"postId"')
      await expect(loader[method](1, { query: { 'author.id': 0 } }, { key: 'author.id' })).rejects.toThrow(
        '"author.id"'
      )
      expect(cacheParamsFn).not.toHaveBeenCalled()
      expect(find).not.toHaveBeenCalled()
    })

    it('preserves conditions on the lookup field inside $and and $or', async () => {
      const posts = new ServiceLoader({ app, serviceName: 'posts' })
      const query = {
        $and: [{ id: { $gt: 1 } }, { $or: [{ id: 1 }, { id: 3 }] }],
        $select: ['id']
      }

      expect(await posts[method]([1, 2, 3], { query })).toEqual([null, null, { id: 3 }])
    })

    it('sorts each group while preserving input order and batching equivalent sorts', async () => {
      const comments = new ServiceLoader({ app: makeApp(), serviceName: 'comments' }).key('postId').multi()
      const find = vi.spyOn(comments.options.service, method === 'load' ? 'find' : '_find')
      const params = { query: { $sort: { id: -1 } } }
      const [groups, first] = await Promise.all([
        comments[method]([2, 1, 2], params),
        comments[method](1, { query: { $sort: { id: -1 } } })
      ])

      expect(groups).toMatchObject([
        [{ id: 15 }, { id: 14 }],
        [{ id: 13 }, { id: 12 }, { id: 11 }],
        [{ id: 15 }, { id: 14 }]
      ])
      expect(await comments[method](1, params)).toBe(first)
      expect(find).toHaveBeenCalledTimes(1)
      expect(find).toHaveBeenCalledWith({
        paginate: false,
        query: { $sort: { id: -1 }, postId: { $in: [2, 1] } }
      })
    })

    it('keeps sort field priority in the cache key', async () => {
      const comments = new ServiceLoader({ app, serviceName: 'comments' }).key('postId').multi()
      const byId = { query: { $sort: { id: -1, text: 1 } } }
      const byText = { query: { $sort: { text: 1, id: -1 } } }
      const [descending, ascending] = await Promise.all([
        comments[method](1, byId),
        comments[method](1, byText)
      ])
      expect(descending).toMatchObject([{ id: 13 }, { id: 12 }, { id: 11 }])
      expect(ascending).toMatchObject([{ id: 11 }, { id: 12 }, { id: 13 }])
    })

    it('rejects pagination in both modes and sorting without multi()', async () => {
      const loader = new ServiceLoader({ app, serviceName: 'comments' })
      for (const query of [{ $limit: 1 }, { $skip: 1 }]) {
        Object.freeze(query)
        for (const handle of [loader, loader.multi()]) {
          await expect(handle[method](1, { query })).rejects.toThrow('cannot contain')
          await expect(handle[method]([], { query })).rejects.toThrow('cannot contain')
        }
      }
      await expect(loader[method](1, { query: { $sort: { id: 1 } } })).rejects.toThrow('$sort')
    })
  })

  it('throws when the service lacks find or _find', async () => {
    const loader = new ServiceLoader({ app: mockApp({}), serviceName: 'missing' })
    await expect(loader.load(1)).rejects.toThrow('does not have a find method')
    await expect(loader._load(1)).rejects.toThrow('does not have a _find method')
  })

  it.each(['load', '_load'] as const)(
    'looks up a post by body with the expected hooks for %s',
    async (method) => {
      const posts = new ServiceLoader({ app, serviceName: 'posts' }).key('body')
      const callback = vi.fn()
      const result = await posts[method]('John post', { callback })
      assert.deepEqual(result, await app.service('posts').get(1))
      expect(callback).toHaveBeenCalledTimes(method === 'load' ? 1 : 0)
    }
  )

  it.each(['load', '_load'] as const)('groups comments by post through %s', async (method) => {
    const comments = new ServiceLoader({ app, serviceName: 'comments' }).key('postId').multi()
    const groups = await Promise.all(
      [1, 2].map((postId) => app.service('comments').find({ paginate: false, query: { postId } }))
    )
    assert.deepEqual(await comments[method](1), groups[0])
    assert.deepEqual(await comments[method]([2, 1]), [groups[1], groups[0]])
  })

  describe('DataLoader caching', () => {
    it('reuses a pending request for identical lookups', async () => {
      let resolveResult!: (value: ResultWithId[]) => void
      let markStarted!: () => void
      let calls = 0
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const result = new Promise<ResultWithId[]>((resolve) => {
        resolveResult = resolve
      })
      const service = {
        find() {
          calls++
          markStarted()
          return result
        }
      }
      const loader = new ServiceLoader({ app: mockApp(service), serviceName: 'posts' })
      const first = loader.load(1)
      await started

      const second = loader.load(1)
      resolveResult([{ id: 1 }])

      assert.deepEqual(await Promise.all([first, second]), [{ id: 1 }, { id: 1 }])
      assert.equal(calls, 1)
    })

    it.each(['load', '_load'] as const)('allows retrying a failed %s request', async (method) => {
      const failure = new Error('Temporary failure')
      const traces: unknown[] = []
      const find = async (params: Params) => {
        traces.push(params.trace)
        if (traces.length === 1) {
          throw failure
        }
        return [{ id: 1 }]
      }
      const loader = new ServiceLoader({
        app: mockApp({ find, _find: find }),
        serviceName: 'posts',
        cacheParamsFn: () => ({})
      })

      const results = await Promise.allSettled([loader[method](1, { trace: 'original' }), loader[method](1)])
      assert.deepEqual(results, [
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure }
      ])
      assert.deepEqual(traces, ['original'])

      const fresh = await loader[method](1, { trace: 'retry' })
      assert.deepEqual(fresh, { id: 1 })
      assert.strictEqual(await loader[method](1), fresh)
      assert.deepEqual(traces, ['original', 'retry'])
    })

    it.each(['load', '_load'] as const)(
      'retries failed array keys through %s while reusing successful keys',
      async (method) => {
        const failure = new Error('Temporary failure')
        const calls: unknown[][] = []
        let failed = false
        const find = async (params: BatchParams) => {
          const ids = params.query.id!.$in
          calls.push(ids)
          if (ids.includes(2) && !failed) {
            failed = true
            throw failure
          }
          return ids.map((id) => ({ id }))
        }
        const loader = new ServiceLoader({
          app: mockApp({ find, _find: find }),
          serviceName: 'posts',
          maxBatchSize: 1
        })

        const first = (await loader[method]([2, 1])) as unknown[]
        assert.deepEqual(first, [failure, { id: 1 }])
        assert.strictEqual(first[0], failure)

        const fresh = (await loader[method]([1, 2])) as unknown[]
        assert.deepEqual(fresh, [{ id: 1 }, { id: 2 }])
        assert.strictEqual(fresh[0], first[1])
        const repeated = (await loader[method]([2, 1])) as unknown[]
        assert.strictEqual(repeated[0], fresh[1])
        assert.strictEqual(repeated[1], fresh[0])
        assert.deepEqual(calls, [[2], [1], [2]])
      }
    )

    it.each([{ id: 1 }, { id: [1] }])(
      'allows fresh loads after an old request for $id fails following clear()',
      async ({ id }) => {
        const failure = new Error('Old request failed')
        let rejectOld!: (error: Error) => void
        let markStarted!: () => void
        let calls = 0
        const started = new Promise<void>((resolve) => {
          markStarted = resolve
        })
        const find = () => {
          calls++
          if (calls === 1) {
            markStarted()
            return new Promise<ResultWithId[]>((_resolve, reject) => {
              rejectOld = reject
            })
          }
          return Promise.resolve([{ id: 1, body: 'fresh' }])
        }
        const loader = new ServiceLoader({ app: mockApp({ find }), serviceName: 'posts' })
        const old = loader.load(id).catch((error: unknown) => error)
        await started

        loader.clear()
        const fresh = await loader.load(id)

        rejectOld(failure)
        const oldResult = await old
        if (Array.isArray(id)) {
          assert.deepEqual(oldResult, [failure])
        } else {
          assert.strictEqual(oldResult, failure)
        }
        assert.deepEqual(await loader.load(id), fresh)
        assert.equal(calls, 2)
      }
    )

    it('clears a pending request without cancelling it', async () => {
      let resolveOld!: (value: ResultWithId[]) => void
      let markStarted!: () => void
      let calls = 0
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const service = {
        find() {
          calls++
          if (calls === 1) {
            markStarted()
            return new Promise<ResultWithId[]>((resolve) => {
              resolveOld = resolve
            })
          }
          return Promise.resolve([{ id: 1, body: 'fresh' }])
        }
      }
      const loader = new ServiceLoader({ app: mockApp(service), serviceName: 'posts' })
      const pending = loader.load(1)
      await started

      assert.strictEqual(loader.clear(), loader)
      assert.equal(loader.options.loaders.size, 0)
      assert.deepEqual(await loader.load(1), { id: 1, body: 'fresh' })

      resolveOld([{ id: 1, body: 'old' }])
      assert.deepEqual(await pending, { id: 1, body: 'old' })
      assert.deepEqual(await loader.load(1), { id: 1, body: 'fresh' })
      assert.equal(calls, 2)
    })
  })

  describe('chained loaders', () => {
    let records: TestRecord[]
    let calls: BatchParams[]
    let loaderApp: ServiceLoaderOptions['app']
    let loader: ServiceLoader

    beforeEach(() => {
      records = [
        { id: 1, label: 'first', group: 'a', body: 'original' },
        { id: 2, label: 'second', group: 'a', body: 'original' },
        { id: 3, label: 'third', group: 'b', body: 'original' }
      ]
      calls = []
      const find = async (params: BatchParams) => {
        calls.push(params)
        return records
          .filter((record) => {
            return Object.entries(params.query).every(([key, condition]) =>
              condition.$in.includes(record[key])
            )
          })
          .map((record) => ({ ...record }))
      }
      const service = { find, _find: find }
      loaderApp = mockApp(service)
      loader = new ServiceLoader({ app: loaderApp, serviceName: 'records' })
    })

    it('preserves chain state in either order without changing the original handle', async () => {
      const keyed = loader.key('label')
      const keyedMulti = keyed.multi()
      const multiKeyed = loader.multi().key('label')
      const regrouped = keyedMulti.key('group').multi()

      assert.strictEqual(keyed.options, loader.options)
      assert.strictEqual(keyedMulti.options, loader.options)
      assert.strictEqual(multiKeyed.options, loader.options)
      assert.deepEqual(await loader.load(1), records[0])
      assert.deepEqual(await keyed.load('first'), records[0])
      assert.deepEqual(await keyedMulti.load('first'), [records[0]])
      assert.deepEqual(await multiKeyed.load('first'), [records[0]])
      assert.deepEqual(await regrouped.load('a'), records.slice(0, 2))
      assert.deepEqual(await keyed.load('second'), records[1])
      assert.deepEqual(await loader.load(3), records[2])
    })

    it('reuses key and value lookups across equivalent chained loaders', async () => {
      const single = await loader.key('label').load('first')
      assert.deepEqual(single, records[0])
      assert.strictEqual(await loader.key('label').load('first'), single)

      const groups = (await loader.key('group').multi()._load(['b', 'a'])) as unknown[]
      assert.deepEqual(groups, [[records[2]], records.slice(0, 2)])
      const repeated = (await loader.multi().key('group')._load(['a', 'b'])) as unknown[]
      assert.strictEqual(repeated[0], groups[1])
      assert.strictEqual(repeated[1], groups[0])
      assert.deepEqual(
        calls.map((params) => params.query),
        [{ label: { $in: ['first'] } }, { group: { $in: ['b', 'a'] } }]
      )
    })

    it.each(['load', '_load'] as const)(
      'applies a key override to one %s and shares equivalent batches',
      async (method) => {
        const labels = loader.key('label').multi()
        const groups = loader.key('group').multi()
        const [first, second] = await Promise.all([
          labels[method]('a', {}, { key: 'group' }),
          groups[method]('b')
        ])
        assert.deepEqual(first, records.slice(0, 2))
        assert.deepEqual(second, [records[2]])
        assert.strictEqual(await groups[method]('a'), first)
        assert.isNull(await labels[method]('a', {}, { key: undefined }))
        assert.deepEqual(await labels[method]('first'), [records[0]])
        assert.deepEqual(
          calls.map(({ query }) => query),
          [{ group: { $in: ['a', 'b'] } }, { label: { $in: ['a'] } }, { label: { $in: ['first'] } }]
        )
      }
    )

    it('uses the default service key when multi is called without key()', async () => {
      assert.deepEqual(await loader.multi().load(1), [records[0]])
      assert.deepEqual(await loader.multi().load([1, 3]), [[records[0]], [records[2]]])
    })

    it('batches and reuses cached results across separately created keyed handles', async () => {
      const results = await Promise.all([
        loader.key('label').load('first'),
        loader.key('label').load('second')
      ])

      assert.deepEqual<unknown>(results, records.slice(0, 2))
      assert.lengthOf(calls, 1)
      assert.deepEqual(calls[0]!.query.label!.$in, ['first', 'second'])
      assert.deepEqual(await loader.key('label').load(['second', 'first']), [records[1], records[0]])
      assert.lengthOf(calls, 1)
    })

    it('batches equivalent multi handles created in different chain orders', async () => {
      const results = await Promise.all([
        loader.key('group').multi().load('a'),
        loader.multi().key('group').load('b')
      ])

      assert.deepEqual(results, [records.slice(0, 2), [records[2]]])
      assert.lengthOf(calls, 1)
      assert.deepEqual(calls[0]!.query.group!.$in, ['a', 'b'])
    })

    it('preserves maxBatchSize and default ID caching on derived handles', async () => {
      const configured = new ServiceLoader({
        app: loaderApp,
        serviceName: 'records',
        maxBatchSize: 1
      })
      const derived = configured.multi().key('id')
      const results = await derived.load([1, 2, 3])

      assert.deepEqual(
        results,
        records.map((record) => [record])
      )
      assert.lengthOf(calls, 3)
      calls.forEach((params) => assert.lengthOf(params.query.id!.$in, 1))
      assert.deepEqual(await derived.load(1), [records[0]])
      assert.deepEqual(await derived.load('1'), [records[0]])
      assert.lengthOf(calls, 3)
    })

    it('replaces params references on full clear across shared derived loaders', async () => {
      const derived = loader.key('label').multi()
      const params = { callback: () => {}, transaction: new Map() }
      await derived.load('first', params)
      const previousNormalizer = loader.options.getLoaderKey
      const [previousKey] = loader.options.loaders.keys()
      records[0]!.body = 'updated'

      assert.strictEqual(derived.clear(), derived)
      assert.notStrictEqual(loader.options.getLoaderKey, previousNormalizer)
      assert.strictEqual(derived.options.getLoaderKey, loader.options.getLoaderKey)

      const fresh = (await derived.load('first', params)) as TestRecord[]
      assert.notInclude([...loader.options.loaders.keys()], previousKey)
      assert.equal(fresh[0]!.body, 'updated')
      assert.strictEqual(await loader.key('label').multi().load('first', params), fresh)
      assert.lengthOf(calls, 2)
    })

    it('clears selected hits and misses across methods and params while keeping other IDs cached', async () => {
      const ids = [1, 2, 4]
      const read = () => Promise.all([loader.load(ids), loader.multi()._load(ids, { tenant: 'a' })])
      const before = await read()
      records[0]!.body = 'updated'
      records.push({ id: 4, label: 'fourth', group: 'b', body: 'new' })

      assert.strictEqual(loader.clear(['1', 4]), loader)
      const after = await read()
      assert.deepEqual(after, [
        [records[0], records[1], records[3]],
        [[records[0]], [records[1]], [records[3]]]
      ])
      assert.deepEqual(
        calls.map((params) => params.query.id!.$in),
        [ids, ids, [1, 4], [1, 4]]
      )
      assert.strictEqual((after[0] as TestRecord[])[1], (before[0] as TestRecord[])[1])
    })

    it('only clears the active field, including lookups with a per-call key', async () => {
      records[0]!.group = '1'
      const byGroup = loader.key('group').multi()
      const single = await loader.load(1)
      const group = await loader.multi().load('1', {}, { key: 'group' })
      records[0]!.body = 'updated'

      assert.strictEqual(byGroup.clear('1'), byGroup)
      assert.strictEqual(await loader.load(1), single)
      const fresh = await byGroup.load('1')
      assert.notStrictEqual(fresh, group)
      assert.deepEqual(fresh, [records[0]])
      assert.lengthOf(calls, 3)
    })

    it('leaves all entries cached for an empty array and treats zero as an ID', async () => {
      records[0]!.id = 0
      const [zero, other] = (await loader.load([0, 2])) as TestRecord[]

      assert.strictEqual(await loader.clear([]).load(0), zero)
      assert.notStrictEqual(await loader.clear(0).load(0), zero)
      assert.strictEqual(await loader.load(2), other)
      assert.deepEqual(
        calls.map((params) => params.query.id!.$in),
        [[0, 2], [0]]
      )
    })

    it('clears every cached variant from base or derived handles after repeated writes', async () => {
      const keyed = loader.key('label')
      const multi = loader.key('group').multi()
      const readAll = () =>
        Promise.all([loader.load(1), keyed.load('first'), multi.load('a'), multi._load('a')]) as Promise<
          [ResultWithId, ResultWithId, ResultWithId[], ResultWithId[]]
        >

      for (const [index, clearer] of [loader, keyed, multi].entries()) {
        const before = await readAll()
        const body = `revision ${index}`
        records[0]!.body = body
        assert.notEqual(before[0].body, body)

        assert.strictEqual(clearer.clear(), clearer)
        assert.equal(loader.options.loaders.size, 0)

        const after = await readAll()
        assert.equal(after[0].body, body)
        assert.equal(after[1].body, body)
        assert.equal(after[2][0]!.body, body)
        assert.equal(after[3][0]!.body, body)
      }
    })

    it('caches a missing result until clear()', async () => {
      assert.isNull(await loader.load(4))
      records.push({ id: 4, label: 'fourth', group: 'b', body: 'new' })
      assert.isNull(await loader.load(4))
      assert.lengthOf(calls, 1)

      loader.clear()
      assert.deepEqual(await loader.load(4), records[3])
      assert.lengthOf(calls, 2)
    })

    it('clears retained derived handles through AppLoader.clear()', async () => {
      const appLoader = new AppLoader({ app: loaderApp })
      const derived = appLoader.service('records').key('group').multi()
      const params = { callback: () => {}, transaction: new Map() }
      await derived.load('a', params)
      const previousNormalizer = derived.options.getLoaderKey
      records[0]!.body = 'updated'

      assert.strictEqual(appLoader.clear(), appLoader)

      assert.notStrictEqual(derived.options.getLoaderKey, previousNormalizer)
      assert.equal(((await derived.load('a', params)) as ResultWithId[])[0]!.body, 'updated')
      assert.lengthOf(calls, 2)
    })

    it('preserves subclass methods and runs subclass initialization on derived handles', async () => {
      class CustomLoader extends ServiceLoader {
        custom: string

        constructor(...args: ConstructorParameters<typeof ServiceLoader>) {
          super(...args)
          this.custom = 'custom'
        }

        customLoad(id: unknown) {
          return this.load(id)
        }
      }
      const custom = new CustomLoader({ app: loaderApp, serviceName: 'records' })
      const derived = custom.key('label').multi()

      assert.instanceOf(derived, CustomLoader)
      assert.equal(derived.custom, 'custom')
      assert.deepEqual(await derived.customLoad('first'), [records[0]])
    })
  })

  describe('cache params serialization', () => {
    it('detects added, removed and replaced fields on reused cyclic params', () => {
      const serialize = createDefaultCacheParamsFn()
      const symbol = Symbol('tenant')
      const items = Array(2)
      const params: Record<PropertyKey, unknown> = { items, [symbol]: 1 }
      params.self = params
      const key = () => serialize(params)
      const original = key()
      key()
      assert.equal(key(), original)
      items[0] = undefined
      assert.notEqual(key(), original)
      delete items[0]
      assert.equal(key(), original)
      items.length++
      assert.notEqual(key(), original)
      items.length--
      assert.equal(key(), original)
      params[symbol] = 2
      assert.notEqual(key(), original)
      params[symbol] = 1
      assert.equal(key(), original)
      params.extra = undefined
      assert.notEqual(key(), original)
      delete params.extra
      assert.equal(key(), original)
      params.self = { items, [symbol]: 1 }
      assert.notEqual(key(), original)
    })

    it('re-evaluates dates and toJSON results even for stable references', () => {
      const serialize = createDefaultCacheParamsFn()
      let tenant = 'a'
      class JsonValue {
        toJSON() {
          return tenant
        }
      }
      const date = new Date(0)
      const params = [{ date }, { custom: new JsonValue() }]
      const keys = params.map(serialize)
      assert.deepEqual(params.map(serialize), keys)
      assert.deepEqual(params.map(serialize), keys)
      tenant = 'b'
      date.setTime(1)
      params.forEach((value, i) => assert.notEqual(serialize(value), keys[i]))
    })

    it('default cache params include primitive params and ordinary data named loader', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const params = {
        provider: 'rest',
        tenant: 0,
        enabled: false,
        label: '',
        optional: undefined,
        nullable: null,
        query: { prop: 1 },
        loader: { app: {} }
      }
      const key = cacheParamsFn(params)
      for (const property of Object.keys(params)) {
        const changed: Record<string, unknown> = { ...params }
        delete changed[property]
        assert.notEqual(cacheParamsFn(changed), key, `${property} must affect cache identity`)
      }
    })

    it('default cache params exclude ServiceLoader and its subclasses regardless of property name', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const app = mockApp({})
      class CustomServiceLoader extends ServiceLoader {}
      const serviceLoader = new ServiceLoader({ app, serviceName: 'posts' })
      const values = [serviceLoader, new CustomServiceLoader({ app, serviceName: 'posts' })]

      for (const value of values) {
        assert.equal(
          cacheParamsFn({ runtime: value, loader: 'ordinary data' }),
          cacheParamsFn({ loader: 'ordinary data' })
        )
        const nested = { query: { runtime: value }, options: [1, value, { runtime: value, loader: true }] }
        assert.equal(
          cacheParamsFn(nested),
          cacheParamsFn({ query: {}, options: [1, undefined, { loader: true }] })
        )
      }
    })

    it('default cache params compare opaque objects and functions by reference', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      class Transaction {}
      for (const create of [() => new Transaction(), () => new Map(), () => new Set(), () => () => {}]) {
        const value = create()
        const first = cacheParamsFn({ value })
        assert.equal(cacheParamsFn({ value }), first)
        assert.notEqual(cacheParamsFn({ value: create() }), first)
      }
    })

    it('default cache params serialize circular runtime objects without mutating params', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const transaction: Record<string, unknown> = {}
      transaction.self = transaction
      const query = Object.freeze({ active: true })
      const params = Object.freeze({
        query,
        transaction,
        callback: () => {},
        loader: new ServiceLoader({ app: mockApp({}), serviceName: 'posts' })
      })
      const key = cacheParamsFn(params)

      assert.strictEqual(params.query, query)
      assert.strictEqual(params.transaction, transaction)
      assert.strictEqual(transaction.self, transaction)
      assert.equal(key, cacheParamsFn({ query, transaction, callback: params.callback }))
    })

    it('default cache params recursively preserve data and reference nested functions', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const callback = () => {}
      const opaque = new Map()
      const shared = Object.freeze({ value: 1 })
      const options = Object.freeze({
        loader: 'nested data',
        items: Object.freeze([shared, shared, Object.freeze({ callback, opaque })])
      })
      const params = Object.freeze({ options, query: Object.freeze({ callback }) })
      const key = cacheParamsFn(params)

      assert.equal(
        key,
        cacheParamsFn({
          query: { callback },
          options: {
            loader: 'nested data',
            items: [{ value: 1 }, { value: 1 }, { callback, opaque }]
          }
        })
      )
      assert.notEqual(key, cacheParamsFn({ ...params, options: { ...options, items: [shared] } }))
      assert.notEqual(key, cacheParamsFn({ ...params, query: { callback: () => {} } }))
      assert.strictEqual(params.options.items[0], shared)
    })

    it('cache encoding distinguishes special primitives, types, and sparse arrays', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const values = [
        undefined,
        null,
        false,
        '',
        0,
        -0,
        NaN,
        Infinity,
        -Infinity,
        1,
        BigInt(1),
        '1',
        Symbol('same'),
        Symbol('same'),
        {},
        [],
        [undefined],
        Array(1),
        new Date(0),
        new Date(NaN),
        '1970-01-01T00:00:00.000Z'
      ]
      const keys = values.map((value) => cacheParamsFn({ value }))
      assert.equal(new Set(keys).size, values.length)
      const arrays = values.map((value) => cacheParamsFn({ nested: [value] }))
      assert.equal(new Set(arrays).size, values.length)
      assert.notEqual(cacheParamsFn({}), keys[0])
    })

    it('cache encoding cannot confuse ordinary data with reference tokens', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const key = cacheParamsFn({ value: () => {} })
      const [, entries] = JSON.parse(key).at(-1) as [string, [[string, string], [string, string]][]]
      const [, [, reference]] = entries.find(([encodedKey]) => encodedKey[1] === 'value')!

      assert.exists(reference)
      assert.notEqual(key, cacheParamsFn({ value: { reference } }))
      assert.notEqual(key, cacheParamsFn({ value: ['reference', reference] }))
    })

    it('cache encoding handles null-prototype objects and enumerable symbol properties', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const symbol = Symbol('key')
      const value = Object.assign(Object.create(null), { [symbol]: 1, nested: { value: 2 } })
      const equivalent = { nested: { value: 2 }, [symbol]: 1 }
      const different = { nested: { value: 2 }, [Symbol('key')]: 1 }
      const key = cacheParamsFn({ value })

      assert.equal(key, cacheParamsFn({ value: equivalent }))
      assert.notEqual(key, cacheParamsFn({ value: different }))
    })

    it('cache encoding preserves an own __proto__ property as ordinary data', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const value = JSON.parse('{"__proto__":{"enabled":true}}')
      const key = cacheParamsFn({ value })
      assert.isTrue(Object.prototype.hasOwnProperty.call(value, '__proto__'))
      assert.notEqual(key, cacheParamsFn({ value: {} }))
      assert.notEqual(key, cacheParamsFn({ value: JSON.parse('{"__proto__":{"enabled":false}}') }))
    })

    it('cache encoding compares dates and explicit JSON representations by value', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      class JsonValue {
        toJSON() {
          return { nested: [1, 2] }
        }
      }
      const first = { date: new Date(0), custom: new JsonValue() }
      const second = { custom: new JsonValue(), date: new Date(0) }
      assert.equal(cacheParamsFn(first), cacheParamsFn(second))

      class InvalidJson {
        toJSON() {
          throw new Error('Cannot serialize')
        }
      }
      const value = new InvalidJson()
      assert.equal(cacheParamsFn({ value }), cacheParamsFn({ value }))
      assert.notEqual(cacheParamsFn({ value }), cacheParamsFn({ value: new InvalidJson() }))
    })

    it('default cache params reference circular edges in objects and arrays', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const value: { data: number[]; self?: unknown } = { data: [1, 2] }
      value.self = value
      const array: unknown[] = [value]
      array.push(array)
      const key = cacheParamsFn({ array })

      assert.equal(key, cacheParamsFn({ array }))
      assert.strictEqual(array[0], value)
      assert.strictEqual(array[1], array)
      assert.strictEqual(value.self, value)
      value.data.push(3)
      assert.notEqual(key, cacheParamsFn({ array }))
      value.data.pop()
      assert.equal(key, cacheParamsFn({ array }))
    })

    it('default cache params treat AppLoader as an ordinary opaque object', () => {
      const cacheParamsFn = createDefaultCacheParamsFn()
      const first = new AppLoader({ app: mockApp({}) })
      const second = new AppLoader({ app: mockApp({}) })
      const key = cacheParamsFn({ loader: first })

      assert.notEqual(key, cacheParamsFn({}))
      assert.equal(key, cacheParamsFn({ loader: first }))
      assert.notEqual(key, cacheParamsFn({ loader: second }))
    })
  })
})
