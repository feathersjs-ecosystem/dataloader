---
outline: deep
---

# Utilities and custom DataLoaders

For services with a standard `find()` method, use [ServiceLoader](./service-loader.md). For a custom bulk endpoint, the package also exports `DataLoader` and helpers for matching results to keys.

## Write a batch function

Suppose `directory.fetchUsers(ids)` returns users in any order and omits missing IDs. Use `uniqueResults` to put each response in the position DataLoader expects.

```js
import {
  DataLoader,
  cacheKeyFn,
  uniqueResults
} from 'feathers-dataloader'

const users = new DataLoader(
  async (ids) => {
    const records = await directory.fetchUsers([...ids])

    return uniqueResults(ids, records)
  },
  { cacheKeyFn }
)

const authors = await users.loadMany([7, 3, 7, 99])
```

Create one instance per request. See the [DataLoader documentation](https://github.com/graphql/dataloader) for custom batching options.

## Result helpers

```js
import {
  uniqueKeys,
  uniqueResults,
  uniqueResultsMulti
} from 'feathers-dataloader'

const ada = { id: 7, name: 'Ada' }
const lin = { id: 3, name: 'Lin' }

uniqueKeys([7, 3, 7, 99])
// [7, 3, 99]

uniqueResults([7, 3, 7, 99], [lin, ada])
// [ada, lin, ada, null]

const comments = [{ postId: 101 }, { postId: 101 }]

uniqueResultsMulti([101, 102], comments, 'postId')
// [comments, null]
```

| Helper                                                  | Returns                                        |
| ------------------------------------------------------- | ---------------------------------------------- |
| `uniqueKeys(keys)`                                      | Distinct keys in first-seen order              |
| `uniqueResults(keys, result, key?, defaultValue?)`      | One record per requested key                   |
| `uniqueResultsMulti(keys, result, key?, defaultValue?)` | A group of records per requested key           |
| `cacheKeyFn(value)`                                     | `String(value)`                                |
| `stableStringify(value)`                                | JSON with consistent plain-object key ordering |

Both result helpers accept an array or a paginated result with a `data` array. The matching field defaults to `'id'` and missing results default to `null`.
