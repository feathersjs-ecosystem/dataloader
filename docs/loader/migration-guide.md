---
outline: deep
---

# Migrating to v1

V1 caches individual records, preserves the order of requested IDs, and uses the same options across the app, service, and individual lookup. Most apps can keep their existing `load(id, params)` calls.

```sh
npm install feathers-dataloader@^1
```

V1 requires Node.js 18 or later and `@feathersjs/feathers@^5.0.31`.

## Breaking changes

### Choose the field with `key()`

`key()` chooses the matching field. `multi()` collects all matching records. Update calls that passed a field to `multi()`.

```js
// 0.2
await loader
  .service('comments')
  .multi('postId')
  .load(postId, params)

// v1
await loader
  .service('comments')
  .key('postId')
  .multi()
  .load(postId, params)
```

### Pass options as the third argument

`load()` and `_load()` now accept an options object. Wrap an existing params selector in `{ cacheParamsFn }`.

```js
// 0.2
await users.load(id, params, cacheParamsFn)

// v1
await users.load(id, params, { cacheParamsFn })
```

Set defaults for `key`, `maxBatchSize`, and `cacheParamsFn` on the [app or service](./app-loader.md#options). Options on an [individual lookup](./service-loader.md#load) take precedence.

### Check array order

V1 returns results in **input order**, including repeated IDs. Remove any code that reorders the results to match your input.

| Lookup                   | 0.2 result IDs | v1 result IDs |
| ------------------------ | -------------- | ------------- |
| `users.load([2, 1, 2])`  | `[1, 2, 2]`    | `[2, 1, 2]`   |
| `users.load([2, 10, 1])` | `[1, 10, 2]`   | `[2, 10, 1]`  |

### Review cache params

Version 0.2 used `provider`, `authentication`, `user`, and `query` by default. V1 considers all params so calls for different tenants or transactions stay separate.

Pass consistent params to related lookups. If unrelated metadata splits a batch, use [`cacheParamsFn`](./service-loader.md#cacheparamsfn) to select the fields that matter. Return a plain object and include everything that affects access or results.

### Update other calls and settings

| In 0.2                                                             | In v1                                                                                  |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Loader methods `get`, `_get`, `find`, `_find`                      | Call the Feathers service directly. Use `load` for lookups that can run through `find` |
| `exec()`                                                           | Use `load()` or `_load()`                                                              |
| `$limit` or `$skip` on a lookup                                    | Use the Feathers service directly for pagination                                       |
| `$sort` on a lookup                                                | Use [`multi()`](./service-loader.md#multi) to sort records within each group           |
| `await users.clear()`                                              | `users.clear()` is synchronous and returns the loader                                  |
| `defaultCacheKeyFn` export                                         | Import [`cacheKeyFn`](./loader-utils.md#result-helpers) from `feathers-dataloader`     |
| `cacheKeyFn` loader option                                         | Remove this option. Loaders use `String(value)` so `7` and `'7'` share an entry        |
| `cache`, `cacheMap`, `CacheMap`                                    | Use the request cache and clear affected services after writes                         |
| `batch`, `batchScheduleFn`, `name`, custom `ServiceLoader` classes | Use `maxBatchSize` or [create a custom DataLoader](./loader-utils.md)                  |
| `stringifyKey()`, `defaultCacheParamsFn`                           | Remove direct references. Use `cacheParamsFn` to select cache params                   |

## Performance and memory

Version 0.2 kept a second cache of completed results, including entire arrays. V1 uses DataLoader's per-key cache for both pending and completed lookups. Overlapping lists reuse records without sorting IDs or retaining every list.

| Workload                                         |    0.2.1 |       v1 |       Reduction |
| ------------------------------------------------ | -------: | -------: | --------------: |
| 100 concurrent lookups                           | 198.5 µs |  66.8 µs |   66% less time |
| 100 lookups sharing auth, user, and query params | 471.3 µs | 143.4 µs |   70% less time |
| Retained heap per loader for those shared params | 79.2 KiB | 42.9 KiB | 46% less memory |
| Author lookups for 100 posts with 20 authors     | 587.8 µs | 248.6 µs |   58% less time |

Both versions made one service call per workload. Repeating an identical cached array of 100 IDs took 8.2 µs in 0.2.1 and 17.9 µs in v1 because v1 assembles a fresh array from cached records. Neither version queried the service again.

The first three rows use a mock service. The last uses the Feathers memory adapter. These are local medians on an Apple M3 Pro with Node.js 22.22.0. Heap measurements reflect live loaders after garbage collection. Your results will depend on your params, services, and request patterns.

[Benchmark samples](../../benchmarks/v1.json) · [Comparison script](../../benchmarks/compare.mjs)

To reproduce the comparison, run this from a checkout with dependencies installed and the 0.2.1 commit (`67d4c4e`) in its Git history.

```sh
node --expose-gc benchmarks/compare.mjs > local-results.json
```
