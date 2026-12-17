# feathers-dataloader

Feathers DataLoader is built for Feathers resolvers. Each resolver asks for the records it needs, and the loader batches those lookups and caches results for the request.

```sh
npm install feathers-dataloader
```

## Guides

- [Getting started](./guide.md) — Set up a request loader and batch your first query.
- [Node.js async hooks](./guide.md#nodejs-async-hooks) — Share the request loader automatically across nested services.
- [Populating relationships](./loader/populating-guide.md) — Load authors and comments in Feathers resolvers.
- [Migrating to v1](./loader/migration-guide.md) — Update an existing app and compare performance and memory use.

## API

- [API overview](./loader/index.md) — Choose the right lookup for your relationship.
- [AppLoader](./loader/app-loader.md) — Configure defaults and access services.
- [ServiceLoader](./loader/service-loader.md) — Load records, match by field, and group results.
- [Utilities](./loader/loader-utils.md) — Write a custom DataLoader batch function.
