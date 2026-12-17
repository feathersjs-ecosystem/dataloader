import { feathers, type Params as FeathersParams } from '@feathersjs/feathers'
import { MemoryService } from '@feathersjs/memory'
import { expect, expectTypeOf, it } from 'vitest'
import { AppLoader, uniqueResults, uniqueResultsMulti } from '../src/index.js'

interface User {
  id: number
  name: string
}

interface UserParams extends FeathersParams {
  tenantId: string
}

it('accepts native Feathers params and service-specific params without casts', async () => {
  const user: User = { id: 7, name: 'Ada' }
  const app = feathers().use('users', new MemoryService<User>({ store: { 7: user } }))
  const users = new AppLoader({ app }).service('users')
  const params: FeathersParams = { provider: 'rest' }
  const scoped: UserParams = { tenantId: 'north' }

  expect(await users.load(7, params)).toEqual(user)
  expect(await users._load(7, scoped, { cacheParamsFn: () => scoped })).toEqual(user)
})

it('preserves the record interface for individual and grouped results', () => {
  const users: User[] = [{ id: 7, name: 'Ada' }]

  expectTypeOf(uniqueResults([7, 8], users)).toEqualTypeOf<(User | null)[]>()
  expectTypeOf(uniqueResultsMulti([7, 8], { data: users })).toEqualTypeOf<(User[] | null)[]>()
})
