import assert from 'node:assert/strict'
import { feathers } from '@feathersjs/feathers'
import { MemoryService } from '@feathersjs/memory'
import { AppLoader } from 'feathers-dataloader'

const app = feathers()

app.use(
  'posts',
  new MemoryService({
    store: {
      101: { id: 101, userId: 7 },
      102: { id: 102, userId: 3 },
      103: { id: 103, userId: 7 },
      104: { id: 104, userId: 99 }
    }
  })
)

app.use(
  'users',
  new MemoryService({
    store: {
      3: { id: 3, name: 'Lin' },
      7: { id: 7, name: 'Ada' }
    }
  })
)

// Count real service calls, including the keys each batch sends to Feathers.
const batches = []

app.service('users').hooks({
  before: {
    find: [
      async ({ params }) => {
        batches.push(params.query.id.$in)
      }
    ]
  }
})

// One request starts here. Both services contain only public demo data.
const loader = new AppLoader({ app })

const posts = await app
  .service('posts')
  .find({ paginate: false })

const users = loader.service('users')
const authors = await Promise.all(
  posts.map((post) => users.load(post.userId))
)

const names = authors.map((author) => author?.name ?? null)

assert.deepEqual(names, ['Ada', 'Lin', 'Ada', null])
assert.deepEqual(batches, [[7, 3, 99]])

console.log('Author names', names)
console.log('Users.find batches', batches)

// A different order still hits the same cache, including the missing author.
const reordered = await users.load([99, 3, 7])

assert.deepEqual(reordered, [null, authors[1], authors[0]])
assert.equal(batches.length, 1)

console.log(
  'Extra queries for [99, 3, 7]',
  batches.length - 1
)

// Refresh Ada after the write. Lin stays cached.
await app
  .service('users')
  .patch(7, { name: 'Ada Lovelace' })

const [fresh, cached] = await users.clear(7).load([7, 3])

assert.equal(fresh.name, 'Ada Lovelace')
assert.strictEqual(cached, authors[1])
assert.deepEqual(batches, [[7, 3, 99], [7]])

console.log('After clear(7)', fresh.name)
console.log('Refetched IDs', batches[1])
