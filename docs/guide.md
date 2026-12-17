# Getting started

Suppose a page shows 20 posts. Each post has a `userId`, and you want to display the author's name. Feathers DataLoader can fetch all the authors in one call to `users.find()`.

## Create a loader per request

Choose one of the following hooks. Both make the request's loader available to Feathers resolvers as `context.params.loader`.

### Pass the loader in params

Register this application hook once. It creates a loader at the start of a request and reuses it when a service passes it along.

```js
import { AppLoader } from 'feathers-dataloader'

const initializeLoader = async (context) => {
  context.params.loader ??= new AppLoader({
    app: context.app
  })
}

app.hooks({
  before: { all: [initializeLoader] }
})
```

### Node.js async hooks

To share the loader automatically across nested service calls, use this `around` hook instead. Create the `AsyncLocalStorage` instance once per app.

```js
import { AsyncLocalStorage } from 'node:async_hooks'
import { AppLoader } from 'feathers-dataloader'

const storage = new AsyncLocalStorage()

const initializeLoader = async (context, next) => {
  const loader =
    context.params.loader ??
    storage.getStore() ??
    new AppLoader({ app: context.app })

  context.params.loader = loader

  return storage.run(loader, () => next())
}

app.hooks({
  around: { all: [initializeLoader] }
})
```

Nested services get the same `context.params.loader` even when you omit `loader` from their params. Each new request gets its own cache. Continue passing the authentication, tenant, and transaction details each service needs.

## Load the authors

In a hook or resolver, get the users service from `context.params.loader`. This example passes the loader explicitly and works with either setup.

```js
const { loader, provider, authentication, user } =
  context.params

const users = loader.service('users')
const params = { loader, provider, authentication, user }

const authors = await Promise.all(
  posts.map((post) => users.load(post.userId, params))
)
```

If the posts have author IDs `[7, 3, 7]`, the users service receives one query for `[7, 3]`. The first and third posts share the same author.

When you already have the IDs, you can pass the array directly.

```js
const authors = await users.load([7, 3, 7], params)
```

Both examples return the authors in post order. Later lookups with the same params reuse the cached results.

## Refresh after a write

After a successful write, clear the ID you changed. The next lookup fetches the updated record and keeps other users cached.

```js
await app
  .service('users')
  .patch(7, { name: 'Ada Lovelace' }, params)

const updated = await users.clear(7).load(7, params)
```

Use `users.clear([7, 3])` after a bulk update. If you also look up users by email, [clear the affected email](./loader/service-loader.md#clear) or use `users.clear()` to clear every lookup on the users service.

### Clear caches with an after hook

Make `clearServiceCache` the **first after hook** for each write so later hooks read fresh data. Register it once on the app to clear the cache for whichever service handled the write.

```js
const clearServiceCache = async (context) => {
  const { loader } = context.params

  loader.service(context.path).clear()
}

app.hooks({
  after: {
    create: [clearServiceCache],
    update: [clearServiceCache],
    patch: [clearServiceCache],
    remove: [clearServiceCache]
  }
})
```

Patching a user clears all user lookups in the current request, including lookups by email. Other services stay cached. Pass the same loader to the write and the next read, or use [Node.js async hooks](#nodejs-async-hooks).

Feathers runs service `after` hooks before app `after` hooks. If a service hook reads from the loader, register the clearing hook on that service before the read.

### Clear only the affected IDs

If you look up records only by ID, use `clearServiceCacheById` in place of `clearServiceCache` to keep other records cached. Read the IDs from `context.result` so the hook handles both a single record and an array of records from a bulk write.

```js
const clearServiceCacheById = async (context) => {
  const { path, result, service } = context
  const { loader } = context.params
  const idField = service.options?.id ?? 'id'
  const records = Array.isArray(result) ? result : [result]
  const ids = records.map((record) => record[idField])

  loader.service(path).key(idField).clear(ids)
}

app.service('users').hooks({
  after: {
    create: [clearServiceCacheById],
    update: [clearServiceCacheById],
    patch: [clearServiceCacheById],
    remove: [clearServiceCacheById]
  }
})
```

For example, if a bulk patch returns users 7 and 3, the hook clears those two IDs and keeps user 9 cached. Include the ID field in each write result.

### Clear IDs inside a service

Override the adapter's underscored methods to clear IDs before any `after` hook runs. Keep your [request loader setup](#create-a-loader-per-request) and skip the cache-clearing hooks for this service.

Public methods like `patch()` call the underscored methods internally. Direct calls like `_patch(7, data, { loader })` bypass Feathers hooks, so pass the request loader explicitly.

```js
import { MemoryService } from '@feathersjs/memory'

class UsersService extends MemoryService {
  clearCache(result, params) {
    const records = Array.isArray(result)
      ? result
      : [result]
    const ids = records.map((record) => record[this.id])

    params?.loader?.service('users').key(this.id).clear(ids)

    return result
  }

  async _create(data, params) {
    const result = await super._create(data, params)
    if (Array.isArray(result)) return result

    return this.clearCache(result, params)
  }

  async _update(id, data, params) {
    const result = await super._update(id, data, params)
    return this.clearCache(result, params)
  }

  async _patch(id, data, params) {
    const result = await super._patch(id, data, params)
    return this.clearCache(result, params)
  }

  async _remove(id, params) {
    const result = await super._remove(id, params)
    if (Array.isArray(result)) return result

    return this.clearCache(result, params)
  }
}

app.use('users', new UsersService({ multi: true }))
```

`MemoryService` calls `_create()` and `_remove()` once per record during bulk writes. By the time those methods return an array, each ID has already been cleared. A bulk `_patch()` returns all changed records at once, so `clearCache` clears their IDs together.

If you also cache users by email, use `params.loader.service('users').clear()` in `clearCache` to clear all user lookups.

## Best practices

- **Share one loader per request.** Pass `params.loader` to nested calls or let `AsyncLocalStorage` carry it for you.
- **Start related lookups together.** Use `Promise.all` or pass an array of IDs. Awaiting each lookup in a loop prevents batching.
- **Pass the params each service needs.** Include authentication, tenant, and transaction details as needed. Leave the parent service's query behind. Better yet, build params once per relationship for better performance by avoiding duplicate serialization.
- **Keep the matching field in `$select`.** The loader needs it to match each result to its caller.
- **Treat cached records as shared.** Copy a record before adding fields for one caller.

[Populate posts with resolvers](./loader/populating-guide.md) or [run the example](./examples/posts.mjs) from a checkout with `pnpm build && node docs/examples/posts.mjs`.
