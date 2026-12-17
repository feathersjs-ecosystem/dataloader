---
outline: deep
---

# Populating relationships

A page of posts needs an author and a list of comments for each post. With Feathers resolvers, each post can request its own data while the loader batches the work into one users query and one comments query.

Start with either [request loader setup](../guide.md#create-a-loader-per-request). Both expose the loader on `context.params.loader` inside each resolver. This example uses `@feathersjs/schema` and assumes each post has an `id` and a `userId`.

## Prepare the params

Build the params for the related services once, after authentication. Include the loader so nested calls share the request cache.

```js
const prepareRelations = async (context) => {
  const {
    loader,
    provider,
    authentication,
    user,
    tenantId
  } = context.params

  const params = {
    loader,
    provider,
    authentication,
    user,
    tenantId
  }

  context.params.related = {
    users: params,
    comments: {
      ...params,
      query: { $sort: { createdAt: -1, id: -1 } }
    }
  }
}
```

## Resolve authors and comments

An author is a single lookup by user ID. Comments are grouped by `postId` and sorted newest first within each post. The `id` field breaks ties when two comments have the same `createdAt`.

```js
import {
  hooks as schemaHooks,
  resolve,
  virtual
} from '@feathersjs/schema'

const postResolver = resolve({
  author: virtual((post, context) => {
    const params = context.params.related.users

    return params.loader
      .service('users')
      .load(post.userId, params)
  }),

  comments: virtual(async (post, context) => {
    const params = context.params.related.comments

    const byPost = params.loader
      .service('comments')
      .key('postId')
      .multi()

    return (await byPost.load(post.id, params)) ?? []
  })
})

app.service('posts').hooks({
  around: {
    all: [
      schemaHooks.resolveExternal(),
      schemaHooks.resolveResult(postResolver)
    ]
  },
  before: { all: [prepareRelations] }
})
```

A missing author resolves to `null`. The comments resolver uses `?? []` so a post without comments gets an empty array.

```json
{
  "id": 101,
  "userId": 7,
  "author": { "id": 7, "name": "Ada" },
  "comments": []
}
```

## Best practices

- Add these fields to your existing result resolver if you already have one.
- Use [Feathers external resolvers](https://feathersjs.com/api/schema/resolvers#resolveexternal) on posts, users, and comments to control which fields reach clients.
- Keep the relationship one-way. If posts populate comments, avoid populating the full post again inside every comment.

[ServiceLoader reference](./service-loader.md) · [Getting started](../guide.md)
