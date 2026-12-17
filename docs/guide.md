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

> [!TIP]
> ** This is the recommended setup on the server. Set it and forget it**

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

Nested services get the same `context.params.loader` even when you omit `loader` from their params. Each new request gets its own cache. Continue passing the authentication, provider, transaction or any other params the call may need.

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

## Keep `params` immutable

> There are only two hard things in programming: naming things, cache invalidation, and off by one errors.

Feathers DataLoader goes to great lengths to prevent cache footguns. By default, it includes all params in the cache key and takes a snapshot of plain objects and arrays when it queues a batch.

Suppose one resolver needs the author's name and another needs the full profile. If the first adds `$select` to a shared query, the second inherits that restriction too.

**Reuse `params` freely. Copy the parts you change.** Here, the name lookup gets its own `query`, leaving the original `params` intact.

```js
const summaryParams = {
  ...params,
  query: { ...params.query, $select: ['id', 'name'] }
}

const [summary, profile] = await Promise.all([
  users.load(7, summaryParams),
  users.load(7, params)
])
```

The loader caches the two results separately, so each resolver gets the fields it needs regardless of which runs first.

## Refresh after a write

Choose one of the following approaches. Pass the same loader to the write and the next read, or use [Node.js async hooks](#nodejs-async-hooks).

### Clear caches with an after hook

> [!IMPORTANT]
> **We recommend `loader.clear()` as the safest default after a successful write.** If Ada changes her name, her old name can still appear in lookups by ID or email and in cached posts that include her as the author. Clearing the `AppLoader` removes all of those entries for the current request.

Register `clearAppCache` **first in the service's `after.all` array**. Feathers runs these hooks before method-specific hooks like `after.patch` and before app `after` hooks. Clearing the cache here lets all later hooks read fresh data.

```js
const writeMethods = ['create', 'update', 'patch', 'remove']

const clearAppCache = async (context) => {
  if (!writeMethods.includes(context.method)) return

  context.params.loader.clear()
}

app.service('users').hooks({
  after: { all: [clearAppCache] }
})
```

Register the hook on each service that handles writes. Checking `context.method` keeps the cache intact on reads like `find` and `get`.

### Clear one service

If other services don't cache user data, use `clearServiceCache` to clear all user lookups, including lookups by email. Other services stay cached.

```js
const writeMethods = ['create', 'update', 'patch', 'remove']

const clearServiceCache = async (context) => {
  if (!writeMethods.includes(context.method)) return

  const { loader } = context.params

  loader.service(context.path).clear()
}

app.service('users').hooks({
  after: { all: [clearServiceCache] }
})
```

### Clear only the affected IDs

If you look up records only by ID, use `clearServiceCacheById` in place of `clearServiceCache` to keep other records cached. Read the IDs from `context.result` so the hook handles both a single record and an array of records from a bulk write.

```js
const writeMethods = ['create', 'update', 'patch', 'remove']

const clearServiceCacheById = async (context) => {
  if (!writeMethods.includes(context.method)) return

  const { path, result, service } = context
  const { loader } = context.params
  const idField = service.options?.id ?? 'id'
  const records = Array.isArray(result) ? result : [result]
  const ids = records.map((record) => record[idField])

  loader.service(path).key(idField).clear(ids)
}

app.service('users').hooks({
  after: { all: [clearServiceCacheById] }
})
```

For example, if a bulk patch returns users 7 and 3, the hook clears those two IDs and keeps user 9 cached. Include the ID field in each write result.

### Clear IDs manually

If you know which IDs changed, you can clear them directly after a successful write.

```js
await app
  .service('users')
  .patch(7, { name: 'Ada Lovelace' }, params)

const updated = await users.clear(7).load(7, params)
```

Use `users.clear([7, 3])` after a bulk update. If you also look up users by email, [clear the affected email](./loader/service-loader.md#clear) or use `users.clear()` to clear every lookup on the users service.

### Clear the request cache inside a service

> [!IMPORTANT]
> **We recommend clearing the cache inside the service.** It's the safest approach because the service handles every successful write automatically, so there's no separate cache-clearing hook to forget.
>
> **Pass the request loader explicitly when calling an underscored method directly**, as in `_patch(7, data, { loader })`. These calls bypass Feathers hooks, including the hook that supplies `params.loader`. Without the loader, the write leaves the cache unchanged.

Keep your [request loader setup](#create-a-loader-per-request) and wrap your service class with `withCacheClearing`. The wrapper clears the request's entire `AppLoader` before any `after` hook runs.

```js
function withCacheClearing(Service) {
  return class extends Service {
    clearCache(result, params) {
      params?.loader?.clear()

      return result
    }

    async _create(data, params) {
      const result = await super._create(data, params)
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
      return this.clearCache(result, params)
    }
  }
}

const Users = withCacheClearing(UsersService)

app.use('users', new Users(options))
```

## Best practices

- **Share one loader per request.** Pass `params.loader` to nested calls or let `AsyncLocalStorage` carry it for you.
- **Start related lookups together.** Use `Promise.all` or pass an array of IDs. Awaiting each lookup in a loop prevents batching.
- **Pass the params each service needs.** Include authentication, tenant, and transaction details as needed. Leave the parent service's query behind. Better yet, build params once per relationship for better performance by avoiding duplicate serialization.
- **Keep the matching field in `$select`.** The loader needs it to match each result to its caller.
- **Treat cached records as shared.** Copy a record before adding fields for one caller.

Next, [populate posts with resolvers](./loader/populating-guide.md).
