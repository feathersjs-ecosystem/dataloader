import { assert, describe, expect, it } from 'vitest'
import { AppLoader, ServiceLoader } from '../src/index.js'
import { makeApp } from './utils.js'

describe('appLoader.test', () => {
  const app = makeApp()

  it('shares service settings and batches across path aliases', async () => {
    const loader = new AppLoader({
      app: makeApp(),
      services: { posts: { key: 'userId', maxBatchSize: 2, cacheParamsFn: () => ({}) } }
    })
    const posts = loader.service('/posts/')
    assert.instanceOf(posts, ServiceLoader)
    assert.strictEqual(posts, loader.service('posts'))
    assert.strictEqual(posts, loader.service('posts/'))
    assert.equal(posts.options.maxBatchSize, 2)

    let calls = 0
    const callback = async () => {
      calls++
    }
    const [first, second] = await Promise.all([
      posts.load(101, { callback, trace: 1 }),
      loader.service('/posts').load(102, { callback, trace: 2 })
    ])
    assert.isNotNull(first)
    assert.isNotNull(second)
    assert.equal(calls, 1)
    assert.equal(loader.options.loaders.size, 1)
  })

  it('clears cached results through any spelling of a service path', async () => {
    const app = makeApp()
    const loader = new AppLoader({ app })
    const users = loader.service('users')
    const alias = loader.service('/users/')
    const original = await alias.load(101)
    await app.service('users').patch(101, { name: 'Updated' })
    users.clear()
    const updated = await alias.load(101)
    assert.notStrictEqual(updated, original)
    assert.deepEqual(updated, { id: 101, name: 'Updated' })
    assert.strictEqual(await users.load(101), updated)
  })

  it('normalizes configured paths and preserves root and internal slashes', () => {
    const app = makeApp()
    for (const path of ['/', 'teams/users', 'teams//users']) {
      app.use(path, { find: async () => [] })
    }
    const loader = new AppLoader({
      app,
      services: { '/teams/users/': { key: 'email' }, '/': { maxBatchSize: 3 } }
    })
    const users = loader.service('teams/users')
    assert.equal(users.state.key, 'email')
    assert.strictEqual(loader.service('///teams/users//'), users)
    assert.notStrictEqual(loader.service('teams//users'), users)
    assert.strictEqual(loader.service(''), loader.service('/'))
    assert.equal(loader.service('///').options.maxBatchSize, 3)
  })

  it('uses the last configured alias regardless of which path is requested first', () => {
    const services = { users: { key: 'name' }, '/users/': { maxBatchSize: 2 } }
    const loader = new AppLoader({ app, services })
    const users = loader.service('users')
    assert.equal(users.state.key, 'id')
    assert.equal(users.options.maxBatchSize, 2)
    assert.strictEqual(loader.service('/users/'), users)
  })

  it('validates the batch size after resolving app, service and call overrides', async () => {
    const loader = new AppLoader({
      app,
      maxBatchSize: NaN,
      services: { posts: { maxBatchSize: 2 }, comments: { maxBatchSize: 1.5 } }
    })

    await expect(loader.service('users').load(101)).rejects.toThrow(/maxBatchSize/)
    assert.isNotNull(await loader.service('posts').load(1))
    const comments = loader.service('comments')
    await expect(comments.load(11)).rejects.toThrow(/maxBatchSize/)
    assert.isNotNull(await comments.load(11, {}, { maxBatchSize: 1 }))
  })

  it('rejects an explicit null batch size instead of inheriting the app default', async () => {
    const loader = new AppLoader({
      app,
      maxBatchSize: 2,
      // @ts-expect-error JavaScript callers can supply null.
      services: { posts: { maxBatchSize: null } }
    })
    await expect(loader.service('posts').load(1)).rejects.toThrow(/maxBatchSize/)
  })

  it('creates a separate default cache params registry per service loader', () => {
    const first = new AppLoader({ app })
    const second = new AppLoader({ app })
    const getLoaderKey = first.service('posts').options.getLoaderKey

    assert.strictEqual(first.service('posts').options.getLoaderKey, getLoaderKey)
    assert.notStrictEqual(first.service('comments').options.getLoaderKey, getLoaderKey)
    assert.notStrictEqual(second.service('posts').options.getLoaderKey, getLoaderKey)
  })

  it('inherits the app batch size unless a service sets its own', () => {
    const appLoader = new AppLoader({
      app,
      maxBatchSize: 10,
      services: { posts: { maxBatchSize: undefined }, users: { maxBatchSize: 1 } }
    })
    const serviceLoader = appLoader.service('posts')
    assert.equal(serviceLoader.options.maxBatchSize, 10)
    assert.equal(appLoader.service('comments').options.maxBatchSize, 10)
    assert.equal(appLoader.service('users').options.maxBatchSize, 1)
  })

  it('inherits the app key and lets individual services override it', async () => {
    const appLoader = new AppLoader({
      app: makeApp(),
      key: 'userId',
      services: {
        posts: { key: undefined },
        comments: { key: 'postId' }
      }
    })
    const posts = appLoader.service('posts')
    const comments = appLoader.service('comments').multi()

    assert.equal(((await posts.load(101)) as { id: number }).id, 1)
    assert.isNull(await posts.load(1))
    assert.lengthOf((await comments.load(1)) as unknown[], 3)
    assert.lengthOf((await comments.key('id').load(11)) as unknown[], 1)
    appLoader.clear()
    assert.lengthOf((await comments.load(1)) as unknown[], 3)
  })

  it('selects cache params from the call, service, and app in that order', async () => {
    const loader = new AppLoader({
      app: makeApp(),
      cacheParamsFn: ({ trace }) => ({ trace }),
      services: { posts: { cacheParamsFn: () => ({}) } }
    })
    const posts = loader.service('posts')
    const comments = loader.service('comments')
    const first = { trace: 'first' }
    const second = { trace: 'second' }
    const post = await posts.load(1, first)
    assert.strictEqual(await posts.load(1, second), post)
    const byTrace = await posts.load(1, second, { cacheParamsFn: (params) => params })
    assert.notStrictEqual(byTrace, post)
    assert.strictEqual(await posts.load(1, second), post)
    const comment = await comments.load(11, first)
    assert.notStrictEqual(await comments.load(11, second), comment)
  })

  it('keeps global and service cache params selectors after clear()', async () => {
    const loader = new AppLoader({
      app: makeApp(),
      cacheParamsFn: ({ tenant }) => ({ tenant }),
      services: {
        users: { cacheParamsFn: ({ tenant, role }) => ({ tenant, role }) }
      }
    })
    const posts = loader.service('posts')
    const comments = loader.service('comments').key('postId').multi()
    const users = loader.service('users')
    const first = { tenant: 1, role: 'first' }
    const second = { tenant: 1, role: 'second' }
    for (let i = 0; i < 2; i++) {
      const post = await posts.load(1, first)
      assert.isNotNull(post)
      assert.strictEqual(await posts.load(1, second), post)
      assert.strictEqual(await posts.load('1', second), post)
      const group = await comments.load(1, first)
      assert.isNotNull(group)
      assert.strictEqual(await comments.load('1', second), group)
      assert.equal(comments.options.loaders.size, 1)
      const user = await users.load(101, first)
      assert.isNotNull(user)
      assert.strictEqual(await users.load('101', first), user)
      await users.load(101, second)
      assert.equal(users.options.loaders.size, 2)
      loader.clear()
    }
  })

  it.each(['global', 'service'] as const)('ignores removed %s loader options', async (scope) => {
    const app = makeApp()
    const unsupported = () => {
      throw new Error('Removed loader options must not run')
    }
    const appLoader =
      scope === 'global'
        ? new AppLoader({
            app,
            // @ts-expect-error AppLoader always uses the default lookup key function.
            cacheKeyFn: unsupported,
            cache: false,
            batch: false,
            batchScheduleFn: unsupported,
            name: 'ignored'
          })
        : new AppLoader({
            app,
            services: {
              posts: {
                // @ts-expect-error The lookup key function cannot be overridden per service.
                cacheKeyFn: unsupported,
                cache: false,
                batch: false,
                batchScheduleFn: unsupported,
                name: 'ignored'
              }
            }
          })
    const loader = appLoader.service('posts')
    let calls = 0
    const params = {
      callback: async () => {
        calls++
      }
    }
    const [first] = await Promise.all([loader.load(1, params), loader.load(2, params)])
    const results = (await loader.load([1, 2], params)) as unknown[]

    assert.strictEqual(results[0], first)
    assert.equal(calls, 1)
  })

  it('repeatedly clears caches repopulated through retained and derived handles', async () => {
    const appLoader = new AppLoader({ app: makeApp() })
    const postsLoader = appLoader.service('posts')
    const commentsLoader = appLoader.service('comments')
    const commentsByPost = commentsLoader.key('postId').multi()
    let calls = 0
    const params = {
      callback: async () => {
        calls++
      }
    }

    for (let round = 1; round <= 3; round++) {
      const results = await Promise.all([postsLoader.load(1, params), commentsByPost.load(1, params)])
      assert.isNotNull(results[0])
      assert.lengthOf(results[1] as unknown[], 3)
      assert.equal(calls, round * 2)

      await Promise.all([postsLoader.load(1, params), commentsByPost.load(1, params)])
      assert.equal(calls, round * 2)

      assert.strictEqual(appLoader.clear(), appLoader)
      assert.strictEqual(appLoader.service('posts'), postsLoader)
      assert.strictEqual(appLoader.service('comments'), commentsLoader)
    }
  })
})
