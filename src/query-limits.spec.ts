import { buildSchema, parse, validate } from 'graphql'
import { describe, expect, it, vi } from 'vitest'
import type { QueryLimitOptions } from './query-limits.js'
import { queryLimitsRule } from './query-limits.js'

const schema = buildSchema('type Query { a: Query s: String }')
const check = (query: string, options: Partial<QueryLimitOptions> = {}) =>
  validate(schema, parse(query), [queryLimitsRule({ maxAliases: 3, maxDirectives: 3, maxDepth: 3, ...options })])
const messages = (query: string, options?: Partial<QueryLimitOptions>) => check(query, options).map((e) => e.message)

describe('queryLimitsRule', () => {
  it.each([
    ['aliases', '{ a1: s a2: s a3: s }', '{ a1: s a2: s a3: s a4: s }', 'Aliases limit of 3 exceeded, found 4.'],
    [
      'aliases of __typename',
      '{ a1: __typename }',
      '{ a1: __typename a2: __typename a3: __typename a4: __typename }',
      'Aliases limit of 3 exceeded, found 4.',
    ],
    [
      'directives',
      `{ s ${'@include(if: true) '.repeat(3)} }`,
      `{ s ${'@include(if: true) '.repeat(4)} }`,
      'Directives limit of 3 exceeded, found 4.',
    ],
    ['depth', '{ a { a { s } } }', '{ a { a { a { s } } } }', 'Query depth limit of 3 exceeded, found 4.'],
  ])('admits an operation at the limit of %s, and refuses one over it', (_, at, over, message) => {
    expect(messages(at)).toEqual([])
    expect(messages(over)).toEqual([message])
    expect(check(over)[0]!.extensions.code).toBe('BAD_USER_INPUT')
  })

  it('counts a fragment each time it is spread', () => {
    const fragment = 'fragment F on Query { x: s y: s }'
    expect(messages(`{ ...F } ${fragment}`)).toEqual([])
    expect(messages(`{ ...F ...F } ${fragment}`)).toEqual(['Aliases limit of 3 exceeded, found 4.'])
  })

  it('checks a long chain of doubled fragments without delay', () => {
    const chain = Array.from({ length: 60 }, (_, i) => `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`).join(' ')
    expect(messages(`{ ...F0 } ${chain} fragment F60 on Query { x: s }`, { maxDepth: 1000 })[0]).toContain('Aliases limit of 3 exceeded')
  })

  it('ends when fragments spread each other in a circle', () => {
    expect(() => check('{ ...A } fragment A on Query { ...B } fragment B on Query { ...A }')).not.toThrow()
  })

  it('leaves the fields of __schema out of the depth', () => {
    expect(messages('{ __schema { types { fields { type { ofType { name } } } } } }')).toEqual([])
  })

  it('checks each operation of a document', () => {
    expect(messages('query A { a { a { a { s } } } } query B { a { a { a { s } } } }')).toHaveLength(2)
  })

  it('hides the numbers, and reports each refusal', () => {
    const onReject = vi.fn()
    expect(messages('{ a { a { a { s } } } }', { exposeLimits: false, onReject })).toEqual(['Query depth limit exceeded.'])
    expect(onReject.mock.calls).toEqual([['Query depth', 3, 4]])
  })
})
