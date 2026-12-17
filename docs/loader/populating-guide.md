---
outline: deep
---

# Populating relationships

A page of posts needs an author and a list of comments for each post. With Feathers resolvers, each post can request its own data while the loader batches the work into one users query and one comments query.

Start with either [request loader setup](../guide.md#create-a-loader-per-request). Both expose the loader on `context.params.loader` inside each resolver. This example uses `@feathersjs/schema` and assumes each post has an `id` and a `userId`.

## Resolve authors and comments

Each resolver can pass params directly to `load()`. Calls with equivalent params still batch. The author resolver looks up one user by ID. The comments resolver groups comments by `postId` and sorts each group newest first.

```js
import {
  hooks as schemaHooks,
  resolve,
  virtual
} from '@feathersjs/schema'

const postResolver = resolve({
  author: virtual((post, { params }) => {
    const { loader, user } = params

    return loader
      .service('users')
      .load(post.userId, { user })
  }),

  comments: virtual(async (post, { params }) => {
    const { loader, user } = params

    return loader
      .service('comments')
      .key('postId')
      .multi()
      .load(post.id, {
        user,
        query: { $sort: { createdAt: -1, id: -1 } }
      })
  })
})

app.service('posts').hooks({
  around: {
    all: [
      schemaHooks.resolveExternal(),
      schemaHooks.resolveResult(postResolver)
    ]
  }
})
```

The loader returns `null` for a missing author or a post with no comments.

```json
{
  "id": 101,
  "userId": 7,
  "author": { "id": 7, "name": "Ada" },
  "comments": null
}
```

## Best practices

- Add these fields to your existing result resolver if you already have one.
- If several resolvers repeat the same setup, an optional `before` hook such as `prepareRelations` can build shared params once per request after authentication.
- Use [Feathers external resolvers](https://feathersjs.com/api/schema/resolvers#resolveexternal) on posts, users, and comments to control which fields reach clients.
- Keep the relationship one-way. If posts populate comments, avoid populating the full post again inside every comment.

[ServiceLoader reference](./service-loader.md) · [Getting started](../guide.md)
