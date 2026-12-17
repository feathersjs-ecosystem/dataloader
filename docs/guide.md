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

## Best practices

- **Share one loader per request.** Pass `params.loader` to nested calls or let `AsyncLocalStorage` carry it for you.
- **Start related lookups together.** Use `Promise.all` or pass an array of IDs. Awaiting each lookup in a loop prevents batching.
- **Build params once per relationship.** Include authentication, tenant, and transaction details as needed. Leave the parent service's query behind.
- **Keep the matching field in `$select`.** The loader needs it to match each result to its caller.
- **Treat cached records as shared.** Copy a record before adding fields for one caller.

[Populate posts with resolvers](./loader/populating-guide.md) or [run the example](./examples/posts.mjs) from a checkout with `pnpm build && node docs/examples/posts.mjs`.
