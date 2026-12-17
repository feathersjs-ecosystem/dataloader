<h1 align="center">
  <img src="./docs/assets/feathers-dataloader.svg" alt="feathers-dataloader" width="600">
</h1>

<p align="center">Batch service calls and cache records in Feathers resolvers.</p>

> [!IMPORTANT]
> **Upgrading to v1?** The [migration guide](./docs/loader/migration-guide.md) covers breaking changes, performance gains, and memory use.

## Installation

```bash
npm install feathers-dataloader
```

## TLDR

Fetching three posts with `get()` takes three service calls.

```ts
Promise.all([
  app.service('posts').get(1),
  app.service('posts').get(2),
  app.service('posts').get(3)
])
```

A single `find()` can fetch all three posts.

```ts
app.service('posts').find({
  query: { id: { $in: [1, 2, 3] } }
})
```

Feathers DataLoader lets each caller ask for the post it needs where it needs it. The loader combines the IDs into one query and returns the right post to each caller.

```ts
import { AppLoader } from 'feathers-dataloader'

const loader = new AppLoader({ app: context.app })

Promise.all([
  loader.service('posts').load(1),
  loader.service('posts').load(2),
  loader.service('posts').load(3)
])
```

The loader makes one service call under the hood.

```ts
app.service('posts').find({
  paginate: false,
  query: { id: { $in: [1, 2, 3] } }
})
```

Repeated IDs are fetched once. Results always follow the order you asked for.

![Three loads for posts 2, 1, and 2 become one find for IDs 2 and 1. The callers receive posts 2, 1, and 2.](./docs/assets/batching.svg)

```js
// One record
const post = await loader.service('posts').load(1)

// One record per ID, in input order
const posts = await loader.service('posts').load([2, 1, 2])
// [post2, post1, post2]

// Match a different field
const person = await loader
  .service('users')
  .key('email')
  .load('reader@example.com')

// Return all comments for each post
const comments = await loader
  .service('comments')
  .key('postId')
  .multi()
  .load([1, 2])
```

A missing match returns `null`, including in `multi()` mode.

## Built for Feathers resolvers

Write the `author` resolver for a single post. When Feathers resolves a page of 20 posts, the loader can combine all 20 author lookups into one `users.find()` call. The users service still runs its `find` hooks.

[Set up a request loader](./docs/guide.md#create-a-loader-per-request) with a Feathers hook or [Node.js async hooks](./docs/guide.md#nodejs-async-hooks), then [resolve authors and comments](./docs/loader/populating-guide.md).

## Best practices

- Share one loader across all resolvers and nested calls in a request.
- Use `load()` to run `find()` hooks. Use `_load()` only when you intend to bypass them.
- Use `$sort` with [`multi()`](./docs/loader/service-loader.md#multi) to sort each group. Call the service directly for pagination.
- Clear the request cache [inside the service](./docs/guide.md#clear-the-request-cache-inside-a-service) or with an [after hook](./docs/guide.md#clear-caches-with-an-after-hook) on `create`, `update`, `patch`, and `remove`.

See the [usage guide](./docs/guide.md) for batching and clearing results after writes.

## Documentation

- [Documentation index](./docs/index.md)
- [Usage guide](./docs/guide.md)
- [AppLoader](./docs/loader/app-loader.md)
- [ServiceLoader](./docs/loader/service-loader.md)
- [Utilities and custom DataLoaders](./docs/loader/loader-utils.md)
- [V1 migration guide](./docs/loader/migration-guide.md)
- [Changelog](./CHANGELOG.md)

## Development

Use the pnpm version pinned in `package.json`.

```bash
pnpm install
pnpm run ci      # Type checking, linting, formatting, and tests
pnpm test:watch  # Watch tests
pnpm coverage    # Coverage report
pnpm build       # ESM, CommonJS, and declarations in dist/
```

## License

[MIT](./LICENSE).
