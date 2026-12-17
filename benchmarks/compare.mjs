// Run from the repository root with node --expose-gc benchmarks/compare.mjs > benchmarks/results.json
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { feathers } from '@feathersjs/feathers'
import { MemoryService } from '@feathersjs/memory'

if (!global.gc) throw new Error('Run with node --expose-gc')
const baseline = '67d4c4e7fd5ee912dc7b4a0a504af480b5d32629' // feathers-dataloader 0.2.1
const samples = 10
const memorySamples = 5
const versions = ['v02', 'v1']
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const hashes = {}

// Bundle both versions identically, including working-tree edits, without using dist/.
async function bundle(version) {
  const dir = mkdtempSync(join(tmpdir(), 'feathers-loader-bench-'))
  try {
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir')
    mkdirSync(join(dir, 'src'))
    for (const name of ['index', 'appLoader', 'serviceLoader', 'utils']) {
      const file = 'src/' + name + '.ts'
      const source = version === 'v02' ? git('show', baseline + ':' + file) : readFileSync(file, 'utf8')
      writeFileSync(join(dir, file), source)
    }
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
    execFileSync(
      resolve('node_modules/.bin/tsup'),
      [
        'src/index.ts',
        '--no-config',
        '--format',
        'esm',
        '--target',
        'es2022',
        '--external',
        'dataloader',
        '--external',
        '@feathersjs/errors',
        '--silent'
      ],
      { cwd: dir }
    )
    const file = join(dir, 'dist/index.js')
    hashes[version] = createHash('sha256').update(readFileSync(file)).digest('hex')
    return (await import(pathToFileURL(file))).AppLoader
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const builds = { v02: await bundle('v02'), v1: await bundle('v1') }

const ids = Array.from({ length: 100 }, (_, i) => i + 1)
const sortedIdsV02 = [...ids].sort()
const authors = ids.map((_, i) => 1 + (i % 20))
const pairs = ids.map((_, i) => [1 + Math.floor(i / 10), 11 + (i % 10)])
const query = { active: true }
const context = {
  provider: 'rest',
  authentication: { strategy: 'jwt', accessToken: 'x'.repeat(128) },
  user: { id: 7, role: 'reader', organizationId: 3 },
  query
}
const extended = {
  ...context,
  request: { locale: 'en', flags: ['a', 'b'], tags: ids.slice(0, 20), meta: { source: 'ui' } }
}
const traces = ids.map((traceId) => ({ ...context, traceId }))
const select = ({ provider, authentication, user, query }) => ({ provider, authentication, user, query })
const row = (id) => ({ id, active: true, name: 'User ' + id })
let calls = 0
const service = {
  async find({ query }) {
    calls++
    if (query.postId) {
      return query.postId.$in.flatMap((postId) => [0, 1, 2].map((n) => ({ id: 3 * postId + n, postId })))
    }
    return query.id.$in.map(row)
  }
}
const mock = { service: () => service }
const app = feathers()
app.use('users', new MemoryService({ store: Object.fromEntries(ids.map((id) => [id, row(id)])) }))
app.service('users').hooks({
  before: {
    find: [
      () => {
        calls++
      }
    ]
  }
})

// Iterations per timing sample are fixed across versions. Heap runs keep independent requests alive.
const cases = [
  { name: '100 separate loads', iterations: 150 },
  { name: 'One array of 100 IDs', mode: 'array', iterations: 250 },
  { name: '100 warm single-ID hits', warm: true, iterations: 170 },
  { name: 'One warm array of 100 IDs', mode: 'array', warm: true, iterations: 350 },
  { name: '100 overlapping pairs, 20 IDs', mode: 'pairs', iterations: 100 },
  { name: '100 groups of 3 comments', mode: 'multi', iterations: 100 },
  { name: 'Refresh one ID after 100 cached IDs', mode: 'refresh', iterations: 130 },
  { name: 'Stable auth, user and query', params: context, iterations: 55 },
  { name: 'With nested request metadata', params: extended, iterations: 35 },
  { name: 'Nested metadata, selector', params: extended, select, iterations: 45 },
  { name: 'Nested metadata, one 100-ID array', mode: 'array', params: extended, iterations: 150 },
  { name: '100 trace IDs', varying: true, iterations: 14, keep: 36 },
  { name: '100 trace IDs, selector', varying: true, select, iterations: 45 },
  { name: 'Feathers memory, no params', real: true, iterations: 40 },
  { name: 'Feathers memory, stable params', real: true, params: context, iterations: 28 },
  {
    name: 'Feathers memory, 100 posts with 20 authors',
    real: true,
    params: context,
    keys: authors,
    iterations: 35
  },
  { name: 'Feathers memory, 100 traces', real: true, varying: true, iterations: 18 },
  { name: 'Feathers memory, traces and selector', real: true, varying: true, select, iterations: 28 }
]

function fixture(spec, version) {
  const options = { app: spec.real ? app : mock, cacheParamsFn: spec.select }
  const create = () => new builds[version](options).service('users')
  function run(users) {
    if (spec.mode === 'array') return users.load(ids, spec.params)
    if (spec.mode === 'pairs') return Promise.all(pairs.map((pair) => users.load(pair)))
    if (spec.mode === 'multi') {
      const byPost = version === 'v02' ? users.multi('postId') : users.key('postId').multi()
      return Promise.all(ids.map((id) => byPost.load(id)))
    }
    return Promise.all(
      (spec.keys ?? ids).map((id, i) => users.load(id, spec.varying ? traces[i] : spec.params))
    )
  }
  return { create, run }
}

async function collect() {
  await setImmediate()
  global.gc()
  global.gc()
  return process.memoryUsage().heapUsed
}

async function measure(spec, version, iterations) {
  const { create, run } = fixture(spec, version)
  const shared = spec.warm ? create() : undefined
  if (shared) await run(shared)
  const pool = []
  if (spec.mode === 'refresh') {
    for (let i = 0; i < iterations; i++) {
      const loader = create()
      await Promise.all(ids.map((id) => loader.load(id)))
      pool.push(loader)
    }
  }
  await collect()
  calls = 0
  let result
  const start = performance.now()
  for (let i = 0; i < iterations; i++) {
    if (spec.mode === 'refresh') {
      await pool[i].clear()
      result = await pool[i].load(1)
    } else {
      result = await run(shared ?? create())
    }
  }
  const us = ((performance.now() - start) * 1000) / iterations
  const count = calls / iterations
  if (spec.mode === 'refresh') assert.equal(result.id, 1)
  else if (spec.mode === 'multi')
    assert.deepEqual(
      result.map((group) => group.map((r) => r.postId)),
      ids.map((id) => [id, id, id])
    )
  else if (spec.mode === 'pairs')
    assert.deepEqual(
      result.map((pair) => pair.map((r) => r.id)),
      version === 'v02' ? pairs.map((pair) => [...pair].sort()) : pairs
    )
  else
    assert.deepEqual(
      result.map((r) => r.id),
      spec.mode === 'array' && version === 'v02' ? sortedIdsV02 : (spec.keys ?? ids)
    )
  const expectCalls = spec.warm ? 0 : spec.varying && !spec.select && version === 'v1' ? 100 : 1
  assert.equal(count, expectCalls)
  return { us, calls: count }
}

async function retained(spec, version) {
  const { create, run } = fixture(spec, version)
  const live = []
  const before = await collect()
  for (let i = 0; i < (spec.keep ?? 160); i++) {
    const loader = create()
    await run(loader)
    live.push(loader)
  }
  const filled = await collect()
  const groups = (live[0].loaders ?? live[0].options.loaders).size
  const outer = live[0].cacheMap?.size ?? 0
  for (const loader of live) await loader.clear()
  const cleared = await collect()
  // Keep the service handles reachable while measuring the cleared state.
  assert.equal((live.at(-1).loaders ?? live.at(-1).options.loaders).size, 0)
  return { bytes: (filled - before) / live.length, cleared: (cleared - before) / live.length, groups, outer }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2
}
const results = []
for (const spec of cases) {
  const record = { name: spec.name, iterations: spec.iterations, v02: {}, v1: {} }
  for (let i = -2; i < samples; i++) {
    for (const version of i % 2 ? [...versions].reverse() : versions) {
      const { us, calls } = await measure(spec, version, spec.iterations)
      if (i >= 0) {
        const data = record[version]
        ;(data.us ??= []).push(us)
        data.calls = calls
      }
    }
  }
  if (!spec.warm && !spec.real && spec.mode !== 'refresh') {
    record.live = spec.keep ?? 160
    for (let i = -1; i < memorySamples; i++) {
      for (const version of i % 2 ? [...versions].reverse() : versions) {
        const { bytes, cleared, groups, outer } = await retained(spec, version)
        if (i >= 0) {
          const data = record[version]
          ;(data.bytes ??= []).push(bytes)
          ;(data.cleared ??= []).push(cleared)
          Object.assign(data, { groups, outer })
        }
      }
    }
  }
  results.push(record)
  console.error(
    spec.name,
    versions
      .map((version) => {
        const data = record[version]
        return (
          median(data.us).toFixed(1) +
          ' us, ' +
          data.calls +
          ' calls' +
          (data.bytes ? ', ' + (median(data.bytes) / 1024).toFixed(1) + ' KiB' : '')
        )
      })
      .join(' -> ')
  )
}
const dependencies = Object.fromEntries(
  ['@feathersjs/feathers', '@feathersjs/memory', '@feathersjs/errors', 'dataloader', 'tsup'].map((name) => [
    name,
    JSON.parse(readFileSync('node_modules/' + name + '/package.json', 'utf8')).version
  ])
)
console.log(
  JSON.stringify(
    {
      baseline,
      head: git('rev-parse', 'HEAD'),
      modified: git('diff', '--name-only', 'HEAD', '--', 'src').split('\n'),
      hashes,
      node: process.version,
      os: platform(),
      arch: arch(),
      cpu: cpus()[0].model,
      dependencies,
      samples,
      memorySamples,
      results
    },
    null,
    2
  )
)
