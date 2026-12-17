---
outline: deep
---

# ServiceLoader

A `ServiceLoader` batches lookups for one Feathers service. Get one from [AppLoader](./app-loader.md) or create it directly.

```js
const users = loader.service('users')
```

For a standalone loader, use `new ServiceLoader({ app, serviceName: 'users' })`. It accepts the same `key`, `maxBatchSize`, and `cacheParamsFn` settings as an [app's service configuration](./app-loader.md#options).

## load

`load(value, params?, options?)` returns a promise for a record or an array of results.

```js
const user = await users.load(7, params)
const people = await users.load([7, 3, 7], params)

const match = await users.load('ada@example.org', params, {
  key: 'email'
})
```

| Argument  | Description                                                      |
| --------- | ---------------------------------------------------------------- |
| `value`   | A lookup key or an array of keys                                 |
| `params`  | Feathers params for the related service                          |
| `options` | Override `key`, `maxBatchSize`, or `cacheParamsFn` for this call |

A missing match returns `null`. Arrays preserve input order and duplicates. A failed single lookup rejects the promise. An array lookup returns an `Error` in each position affected by a failed service call.

### Queries

The loader calls `find()` with `paginate: false` and an `$in` condition on the matching field. Pass lookup values as the first argument and use `params.query` for additional filters and projections.

```js
const activeUsers = await users.load([7, 3], {
  ...params,
  query: {
    active: true,
    $select: ['id', 'name']
  }
})
```

Both load methods reject a top-level filter on the matching field because the loader would overwrite it. Conditions inside `$and` and `$or` are preserved. For example, to exclude user 7 when loading by ID, use `query: { $and: [{ id: { $ne: 7 } }] }`.

Include the matching field in `$select`. Only [`multi()`](#multi) accepts `$sort`. Both load methods reject `$limit` and `$skip` because they would paginate the entire batch.

## \_load

`_load(value, params?, options?)` calls `_find()` directly. This bypasses service hooks, including permission checks. Use `load()` by default.

## key

`key(field)` returns a loader that matches records by a different field. The original loader keeps its settings.

```js
const byEmail = users.key('email')
const ada = await byEmail.load('ada@example.org', params)
```

The field can be a dot path if your adapter supports it. Keys are compared as strings, so `7` and `'7'` share a cache entry.

## multi

`multi()` collects every match for each key. Use it for one-to-many relationships.

```js
const byPost = loader
  .service('comments')
  .key('postId')
  .multi()

const comments = (await byPost.load(101, params)) ?? []
const threads = await byPost.load([101, 102], params)
```

If only post 101 has comments, `threads` is `[[commentA, commentB], null]`. Each group follows the service's result order.

Use `$sort` with `load()` or `_load()` to order the records within each group. This returns post 102's comments first, then post 101's, with the newest comments first in each group.

```js
const newestFirst = await byPost.load([102, 101], {
  ...params,
  query: {
    $sort: { createdAt: -1, id: -1 }
  }
})
```

Sort fields take priority in the order you list them. If you use `cacheParamsFn`, keep `query.$sort` in the selected params.

## cacheParamsFn

By default, all params participate in batching and caching. If a field changes between calls but has no effect on the result, you can leave it out of the cache key.

```js
const options = {
  cacheParamsFn: ({ traceId, ...params }) => params
}

const author = await users.load(7, params, options)
```

Return a plain object containing the params that must match. Keep any fields that affect access, filtering, or transaction scope.

Each batch uses the full params from its first uncached lookup. In this example, lookups can share cached records across trace IDs, but each new batch sends its own `traceId` to the service.

## clear

`clear(value?)` removes cached records and misses for one or more values of the current lookup field. It returns the loader immediately, so you can chain a fresh read.

```js
const updated = await users.clear(7).load(7, params)
```

| Call                                          | What gets cleared                        |
| --------------------------------------------- | ---------------------------------------- |
| `users.clear([7, 3])`                         | Users 7 and 3 by ID                      |
| `users.key('email').clear('ada@example.org')` | The lookup for that email                |
| `byPost.clear(101)`                           | The comments group for post 101          |
| `users.clear()`                               | All user lookups, including other fields |

Clearing a value covers all params, `load()`, `_load()`, and `multi()` for that field. Clearing an ID leaves email lookups cached. Use `users.clear()` when a write affects several lookup fields.

An `after` hook can [clear the entire request cache](../guide.md#clear-caches-with-an-after-hook), [clear one service](../guide.md#clear-one-service), or [clear only the affected IDs](../guide.md#clear-only-the-affected-ids). You can also [extend a service](../guide.md#clear-the-request-cache-inside-a-service) to clear the request cache before its `after` hooks run.

## TypeScript

Use `ServiceLoaderOptions` for the constructor and `LoadOptions` for per-call overrides. Both load methods return `Promise<unknown>`. Apply your service's result type at the call site.

```ts
import type { Params } from '@feathersjs/feathers'
import type { AppLoader } from 'feathers-dataloader'

type User = { id: number; name: string }

export async function loadAuthor(
  loader: AppLoader,
  id: number,
  params: Params
) {
  return (await loader
    .service('users')
    .load(id, params)) as User | null
}
```
