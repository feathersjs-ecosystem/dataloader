import { describe, it, expect } from 'vitest'
import { uniqueKeys, uniqueResults, uniqueResultsMulti, stableStringify, cacheKeyFn } from '../src/index.js'

describe('utils.test', () => {
  it('uniqueKeys handles prototype names alongside numeric and string keys', () => {
    const keys = ['constructor', 1, '1', '__proto__', 'constructor', 'toString', 1]
    expect(uniqueKeys(keys)).toEqual(['constructor', 1, '__proto__', 'toString'])
  })

  it('keeps the first value for each string key and matches records across types', () => {
    const keys = [1, '1', '0', 0, '01']
    const one = { id: '1' }
    const zero = { id: 0 }
    expect(uniqueKeys(keys)).toEqual([1, '0', '01'])
    expect(uniqueResults(keys, [zero, one])).toEqual([one, one, zero, zero, null])
    expect(uniqueResultsMulti(keys, [zero, one])).toEqual([[one], [one], [zero], [zero], null])
  })

  it('ignores missing and nullish fields while matching literal strings and falsy values', () => {
    const keys = ['undefined', 'null', 0, false, '']
    const matches = keys.map((code) => ({ nested: { code } }))
    const records = [...matches, {}, { nested: { code: undefined } }, { nested: { code: null } }]

    expect(uniqueResults(keys, records, 'nested.code')).toEqual(matches)
    expect(uniqueResultsMulti(keys, { data: records }, 'nested.code')).toEqual(matches.map((item) => [item]))
  })

  it('compares object IDs by value and matches their string representations', () => {
    class ObjectId {
      constructor(private readonly value: string) {}
      toString() {
        return this.value
      }
    }
    const hex = '507f1f77bcf86cd799439011'
    const first = new ObjectId(hex)
    const second = new ObjectId(hex)
    const records = [{ id: first }, { id: hex }]
    expect(uniqueKeys([first, second, hex])).toEqual([first])
    expect(uniqueKeys([hex, first])).toEqual([hex])
    expect(uniqueResults([second, hex], [records[0]!])).toEqual([records[0], records[0]])
    expect(uniqueResults([first], [records[1]!])).toEqual([records[1]])
    expect(uniqueResultsMulti([second, hex], records)).toEqual([records, records])
  })

  it.each(['constructor', 'toString', '__proto__'])(
    'uniqueResults maps %s without inherited entries',
    (key) => {
      const record = { id: key }
      expect(uniqueResults([key], [])).toEqual([null])
      expect(uniqueResults([key, 'missing', key], [record])).toEqual([record, null, record])
    }
  )

  it.each(['constructor', 'toString', '__proto__'])(
    'uniqueResultsMulti groups %s without inherited entries',
    (key) => {
      const records = [
        { id: key, value: 1 },
        { id: key, value: 2 }
      ]
      expect(uniqueResultsMulti([key], [])).toEqual([null])
      expect(uniqueResultsMulti([key, 'missing', key], records)).toEqual([records, null, records])
    }
  )

  it('uniqueResults maps paginated records in key order and uses a custom fallback', () => {
    const data = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const fallback = { id: 0 }
    expect(uniqueResults([2, 4, 1], { data }, 'id', fallback)).toEqual([data[1], fallback, data[0]])
  })

  it('uniqueResults supports deeply nested dot notation keys', () => {
    const keys = ['x', 'y']
    const results = [
      { a: { b: { c: 'x' } }, val: 1 },
      { a: { b: { c: 'y' } }, val: 2 }
    ]
    const newResults = uniqueResults(keys, results, 'a.b.c')
    expect(newResults).toEqual([
      { a: { b: { c: 'x' } }, val: 1 },
      { a: { b: { c: 'y' } }, val: 2 }
    ])
  })

  it('uniqueResultsMulti maps groups in key order and uses a custom fallback', () => {
    const data = [{ id: 1 }, { id: 2 }, { id: 3 }]
    expect(uniqueResultsMulti([2, 4, 1], data, 'id', [])).toEqual([[data[1]], [], [data[0]]])
  })

  it('uniqueResultsMulti supports dot notation keys', () => {
    const keys = [1, 2]
    const results = [
      { nested: { id: 1 }, name: 'a' },
      { nested: { id: 1 }, name: 'b' },
      { nested: { id: 2 }, name: 'c' }
    ]
    const newResults = uniqueResultsMulti(keys, results, 'nested.id')
    expect(newResults).toEqual([
      [
        { nested: { id: 1 }, name: 'a' },
        { nested: { id: 1 }, name: 'b' }
      ],
      [{ nested: { id: 2 }, name: 'c' }]
    ])
  })

  it('stableStringify returns a consistent result', () => {
    const params1 = stableStringify({
      id: 1,
      array: [
        { id: 1, param: true },
        { param: true, id: 2 }
      ]
    })
    const params2 = stableStringify({
      array: [
        { param: true, id: 1 },
        { id: 2, param: true }
      ],
      id: 1
    })
    expect(params1).toEqual(params2)
  })

  it('stableStringify throws with a function param', () => {
    const fn = () => stableStringify({ func: () => {} })
    expect(fn).toThrow()
  })

  it('stableStringify sorts null-prototype objects like ordinary objects', () => {
    const query = Object.assign(Object.create(null), { z: 2, a: 1 })
    expect(stableStringify({ query })).toBe(stableStringify({ query: { a: 1, z: 2 } }))
  })

  it('stableStringify preserves an own __proto__ property', () => {
    const value = JSON.parse('{"z":2,"__proto__":{"value":1},"a":3}')
    expect(stableStringify(value)).toBe('{"__proto__":{"value":1},"a":3,"z":2}')
  })

  it('cacheKeyFn stringifies primitives and object IDs', () => {
    const _id = {
      toString() {
        return '1'
      }
    }

    expect(cacheKeyFn(1)).toBe('1')
    expect(cacheKeyFn('1')).toEqual('1')
    expect(cacheKeyFn(_id)).toEqual('1')
    expect(cacheKeyFn(0)).toBe('0')
    expect(cacheKeyFn('')).toBe('')
    for (const value of [true, false, 1n, null, undefined, Symbol('id')]) {
      expect(cacheKeyFn(value)).toBe(String(value))
    }
  })
})
