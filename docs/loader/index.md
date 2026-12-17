---
outline: deep
---

# Loader API

Create an [AppLoader](./app-loader.md) for the request. Each call to `loader.service(name)` gives you the [ServiceLoader](./service-loader.md) for that service.

```js
import { AppLoader } from 'feathers-dataloader'

const loader = new AppLoader({ app })
const users = loader.service('users')

const comments = loader
  .service('comments')
  .key('postId')
  .multi()
```

## Choose a lookup

| To load                    | Use                                      | Result                |
| -------------------------- | ---------------------------------------- | --------------------- |
| A user by ID               | `users.load(7, params)`                  | One user              |
| A user by email            | `users.key('email').load(email, params)` | One user              |
| A list of users            | `users.load([7, 3], params)`             | One result per ID     |
| All comments for a post    | `comments.load(101, params)`             | An array of comments  |
| Comments for several posts | `comments.load([101, 102], params)`      | One group per post ID |

A missing record or group returns `null`. An array of keys preserves the order of the keys. `multi()` groups all records that match each key.

## Configure a lookup

Set `key`, `maxBatchSize`, and `cacheParamsFn` on the [app or service](./app-loader.md#options). Override them for one call using the [third argument](./service-loader.md#load).

[Getting started](../guide.md) · [Populating relationships](./populating-guide.md) · [Utilities](./loader-utils.md)
