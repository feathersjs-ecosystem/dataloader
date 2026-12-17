---
outline: deep
---

# AppLoader

An `AppLoader` manages the service loaders for one request. See [Getting started](../guide.md) to set one up in a Feathers hook.

```js
import { AppLoader } from 'feathers-dataloader'

const loader = new AppLoader({
  app,
  maxBatchSize: 100,
  services: {
    comments: {
      key: 'postId',
      maxBatchSize: 50
    }
  }
})
```

## Options

`new AppLoader(options)` accepts the following options.

| Option          | Default                        | Description                                                                          |
| --------------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| `app`           | Required                       | Your Feathers application                                                            |
| `services`      | `{}`                           | Options by service path                                                              |
| `key`           | `service.options.id` or `'id'` | Field to match on returned records                                                   |
| `maxBatchSize`  | `Infinity`                     | Maximum number of keys in one query                                                  |
| `cacheParamsFn` | All params                     | [Select the params used for batching and caching](./service-loader.md#cacheparamsfn) |

Each service can override `key`, `maxBatchSize`, and `cacheParamsFn`. In the example, the users service inherits the 100-key limit. Comments are matched by `postId` in batches of up to 50 post IDs.

## service(path)

Returns the same [ServiceLoader](./service-loader.md) each time you ask for a service.

```js
const author = await loader.service('users').load(7, params)

const comments = await loader
  .service('comments')
  .multi()
  .load(101, params)
```

## clear()

Clears cached results for every service in the current request and returns the loader. We recommend [clearing the cache inside the service](../guide.md#clear-the-request-cache-inside-a-service) after a successful write.

```js
loader.clear()
```

To [clear a single service or ID](./service-loader.md#clear), use `loader.service('users').clear()` or `loader.service('users').clear(7)`.

## TypeScript

Use `AppLoaderOptions` for the constructor and `ServiceConfig` for each entry in `services`. To make the loader available on Feathers params, add this declaration to your application's types.

```ts
import type { AppLoader } from 'feathers-dataloader'
import '@feathersjs/feathers'

declare module '@feathersjs/feathers' {
  interface Params {
    loader?: AppLoader
  }
}
```
