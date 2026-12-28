import { makeExecutableSchema } from '@graphql-tools/schema'
import { merge } from 'es-toolkit/compat'
import type { ExecutionResult } from 'graphql'
import * as graphql from 'graphql'
import { buildSchema as buildGraphQLSchema, execute, GraphQLError, parse, subscribe } from 'graphql'
import { describe, expect, it, vi } from 'vitest'
import type { ShieldOptions, ShieldRule } from './shield.js'
import { allow, applyPermissions, createRule, deny, hasAnyRoleRule, hasAnyScopeRule, hasRoleRule, hasScopeRule } from './shield.js'

const resolved = vi.fn()

const buildSchema = () =>
  makeExecutableSchema({
    typeDefs: `
      type Query { a: Int b: Int items: [Item!] fails: Int }
      type Item { id: Int secret: Int }
      type Subscription { tick: Int }
    `,
    resolvers: {
      Query: {
        a: () => {
          resolved()
          return 1
        },
        b: () => 2,
        items: () => [
          { id: 1, secret: 1 },
          { id: 2, secret: 2 },
        ],
        fails: () => {
          throw new Error('resolver failed')
        },
      },
      Subscription: {
        tick: {
          subscribe: async function* () {
            resolved()
            yield { tick: 1 }
            yield { tick: 2 }
          },
        },
      },
    },
  })

type Rules = Parameters<typeof applyPermissions<Record<string, any>>>[1]
const protect = (rules: Rules, options: ShieldOptions = { fallbackRule: deny }) => applyPermissions(buildSchema(), rules, options)
const run = async (schema: ReturnType<typeof protect>, query: string, contextValue: unknown = {}) =>
  (await execute({ schema, document: parse(query), contextValue })) as ExecutionResult
const throws = (error: Error) => () => {
  throw error
}

describe('applyPermissions', () => {
  it('refuses a field with no rule, and does not call its resolver', async () => {
    resolved.mockClear()
    const { data, errors } = await run(protect({}), '{ a }')
    expect(data).toEqual({ a: null })
    expect(errors).toHaveLength(1)
    expect(errors![0]).toMatchObject({ message: 'Not Authorized!', extensions: { code: 'FORBIDDEN', http: { status: 403 } } })
    expect(resolved).not.toHaveBeenCalled()
  })

  it('uses the rule of the field, then of the type, then the fallback rule', async () => {
    const schema = protect({ Query: { '*': allow, a: deny }, Item: { id: allow } })
    const { data } = await run(schema, '{ a b items { id secret } }')
    expect(data).toEqual({
      a: null,
      b: 2,
      items: [
        { id: 1, secret: null },
        { id: 2, secret: null },
      ],
    })
  })

  it('accepts one rule for a whole type', async () => {
    expect((await run(protect({ Query: allow }), '{ a b }')).data).toEqual({ a: 1, b: 2 })
  })

  it.each([
    ['false', () => false, 'refused'],
    ['a promise of false', async () => false, 'refused'],
    ['an error', () => new Error('from the rule'), 'from the rule'],
    ['a string', () => 'text from the rule', 'text from the rule'],
    ['an empty string', () => '', 'refused'],
    ['a truthy value that is not true', () => 1 as unknown as boolean, 'refused'],
    ['nothing', () => undefined as unknown as boolean, 'refused'],
    ['a throw', throws(new Error('broken rule')), 'refused'],
    ['a rejection', async () => throws(new Error('broken rule'))(), 'refused'],
  ])('refuses when the rule gives %s', async (_, fn, message) => {
    const { data, errors } = await run(
      protect({ Query: { a: createRule('rule')(fn) } }, { fallbackRule: deny, fallbackError: new GraphQLError('refused') }),
      '{ a }',
    )
    expect(data).toEqual({ a: null })
    expect(errors!.map((e) => e.message)).toEqual([message])
  })

  it.each([
    ['throws', throws(new Error('broken rule'))],
    ['rejects', async () => throws(new Error('broken rule'))()],
  ])('with debug, returns the error of a rule that %s', async (_, fn) => {
    const { data, errors } = await run(protect({ Query: { a: createRule('rule')(fn) } }, { fallbackRule: deny, debug: true }), '{ a }')
    expect(data).toEqual({ a: null })
    expect(errors![0]!.message).toBe('broken rule')
  })

  it.each([
    ['sync', () => true],
    ['async', async () => true],
  ])('passes the error of a resolver through, after a %s rule', async (_, fn) => {
    const { errors } = await run(protect({}, { fallbackRule: createRule('rule')(fn) }), '{ fails }')
    expect(errors![0]!.message).toBe('resolver failed')
  })

  it('gives the rule the parent, arguments and context of the field', async () => {
    const ownsItem = createRule<{ id: number }, { id: number }>('ownsItem')((parent, _, context) => parent.id === context.id)
    const { data } = await run(protect({ Query: allow, Item: { id: allow, secret: ownsItem } }), '{ items { secret } }', { id: 2 })
    expect(data).toEqual({ items: [{ secret: null }, { secret: 2 }] })
  })

  it.each([
    ['an unknown type', { Nope: { a: allow } }, 'Nope'],
    ['a type that is not an object type', { Int: allow }, 'Int'],
    ['an unknown field', { Query: { nope: allow } }, 'Query.nope'],
    ['a field name from the object prototype', { Query: { toString: allow } }, 'Query.toString'],
    ['a field with an undefined rule', { Query: { a: undefined } }, 'Query.a'],
    ['a type with an undefined entry', { Query: undefined }, 'Query'],
    ['a value that is not a rule', { Query: { a: () => true } }, 'Query.a'],
    ['an introspection type', { __Type: deny }, '__Type'],
    ['a type with a number', { Query: 5 }, 'Query'],
    ['a type with a function', { Query: () => true }, 'Query'],
    ['a type with an array', { Query: [deny] }, 'Query'],
    ['a type with a Map', { Query: new Map([['a', deny]]) }, 'Query'],
    ['rules that are not an object', [], 'not an object'],
    ["an inherited '*' rule", { Query: Object.create({ '*': allow }) }, 'inherits *'],
    ['an inherited field rule', { Query: Object.create({ a: deny }) }, 'inherits a'],
    ['an inherited type', Object.create({ Query: deny }), 'inherits Query'],
  ])('throws for %s', (_, rules, name) => {
    expect(() => protect(rules as unknown as Rules)).toThrow(name)
  })

  it.each(['a', 'name', 'cache'])('throws when a deep merge writes a rule for the field %s onto a rule', (field) => {
    const admit = () => createRule('admit')(() => true)
    const source = buildGraphQLSchema('type Query { a: Int name: Int cache: Int }')
    const merged = merge({}, { Query: admit() }, { Query: { [field]: deny } })
    expect(() => applyPermissions(source, merged as Rules, { fallbackRule: deny })).toThrow('The rule of Query also holds other rules')
    const { fallbackRule } = merge({}, { fallbackRule: admit() }, { fallbackRule: { [field]: deny } })
    expect(() => applyPermissions(source, {}, { fallbackRule })).toThrow('The rule of fallbackRule also holds other rules')
  })

  it('accepts rules with no prototype', async () => {
    const Query = Object.assign(Object.create(null), { a: allow })
    expect((await run(protect({ Query }), '{ a b }')).data).toEqual({ a: 1, b: null })
  })

  it('throws when the fallback rule is missing', () => {
    expect(() => protect({}, { fallbackRule: undefined as unknown as ShieldRule })).toThrow('fallbackRule')
  })
})

describe('subscriptions', () => {
  const document = parse('subscription { tick }')

  it('refuses at subscribe, before the source starts', async () => {
    resolved.mockClear()
    const result = (await subscribe({ schema: protect({}), document, contextValue: {} })) as ExecutionResult
    expect(result.errors![0]!.extensions.code).toBe('FORBIDDEN')
    expect(resolved).not.toHaveBeenCalled()
  })

  it('checks a contextual rule again for each event', async () => {
    const context = { active: true }
    const isActive = createRule<typeof context>('isActive', { cache: 'contextual' })((_, __, { active }) => active)
    const events = (await subscribe({
      schema: protect({}, { fallbackRule: isActive }),
      document,
      contextValue: context,
    })) as AsyncGenerator<ExecutionResult>
    expect((await events.next()).value.data).toEqual({ tick: 1 })
    context.active = false
    expect((await events.next()).value.errors[0].extensions.code).toBe('FORBIDDEN')
  })

  const repeated = { tick: 1 }
  it.each([
    ['is a primitive', 1, (event: unknown) => event],
    ['is the same object', repeated, (event: unknown) => (event as typeof repeated).tick],
  ])('checks a contextual rule again when the payload of each event %s', async (_, payload, resolve) => {
    const source = makeExecutableSchema({
      typeDefs: 'type Query { a: Int } type Subscription { tick: Int }',
      resolvers: {
        Subscription: {
          tick: {
            subscribe: async function* () {
              yield payload
              yield payload
            },
            resolve,
          },
        },
      },
    })
    const context = { active: true }
    const isActive = createRule<typeof context>('isActive', { cache: 'contextual' })((_, __, { active }) => active)
    const events = (await subscribe({
      schema: applyPermissions(source, {}, { fallbackRule: isActive }),
      document,
      contextValue: context,
    })) as AsyncGenerator<ExecutionResult>
    expect((await events.next()).value.data).toEqual({ tick: 1 })
    context.active = false
    expect((await events.next()).value.errors[0].extensions.code).toBe('FORBIDDEN')
  })

  it('runs a contextual rule once at subscribe and once for each event', async () => {
    const source = makeExecutableSchema({
      typeDefs: 'type Query { a: Int } type Tick { id: Int at: Int } type Subscription { tick: Tick }',
      resolvers: {
        Subscription: {
          tick: {
            subscribe: async function* () {
              yield { tick: { id: 1, at: 1 } }
            },
          },
        },
      },
    })
    const fn = vi.fn(() => true)
    const events = (await subscribe({
      schema: applyPermissions(source, {}, { fallbackRule: createRule('rule', { cache: 'contextual' })(fn) }),
      document: parse('subscription { tick { id at } }'),
      contextValue: {},
    })) as AsyncGenerator<ExecutionResult>
    expect(fn).toHaveBeenCalledTimes(1)
    await events.next()
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('refuses at subscribe when the source comes from the root value', async () => {
    const tick = vi.fn(async function* () {
      yield { tick: 1 }
    })
    const source = buildGraphQLSchema('type Query { a: Int } type Subscription { tick: Int }')
    const start = (fallbackRule: ShieldRule) =>
      subscribe({ schema: applyPermissions(source, {}, { fallbackRule }), document, rootValue: { tick }, contextValue: {} })
    expect(((await start(deny)) as ExecutionResult).errors![0]!.extensions.code).toBe('FORBIDDEN')
    expect(tick).not.toHaveBeenCalled()
    const events = (await start(createRule('admit')(() => true))) as AsyncGenerator<ExecutionResult>
    expect((await events.next()).value.data).toEqual({ tick: 1 })
  })
})

describe('rule cache', () => {
  const query = '{ a b items { id secret } }'

  it.each([
    ['contextual', 1],
    ['no_cache', 7],
  ] as const)('with %s, runs the rule %i time(s) in an operation', async (cache, times) => {
    const fn = vi.fn(async () => true)
    await run(protect({}, { fallbackRule: createRule('rule', { cache })(fn) }), query)
    expect(fn).toHaveBeenCalledTimes(times)
  })

  it('does not keep a result for the next operation with the same context', async () => {
    const context = { active: true }
    const isActive = createRule<typeof context>('isActive', { cache: 'contextual' })((_, __, { active }) => active)
    const schema = protect({}, { fallbackRule: isActive })
    expect((await run(schema, '{ a }', context)).data).toEqual({ a: 1 })
    context.active = false
    expect((await run(schema, '{ a }', context)).data).toEqual({ a: null })
  })

  it('keeps the results of two rules with the same name apart', async () => {
    const options = { cache: 'contextual' } as const
    const schema = protect({ Query: { a: createRule('same', options)(() => true), b: createRule('same', options)(() => false) } })
    expect((await run(schema, '{ a b }')).data).toEqual({ a: 1, b: null })
  })

  it.each([undefined, null, 'user-1'])('runs a contextual rule once in each operation when the context is %s', async (contextValue) => {
    const fn = vi.fn(() => true)
    const schema = protect({}, { fallbackRule: createRule('rule', { cache: 'contextual' })(fn) })
    expect((await execute({ schema, document: parse('{ a b }'), contextValue })).data).toEqual({ a: 1, b: 2 })
    expect(fn).toHaveBeenCalledTimes(1)
    await execute({ schema, document: parse('{ a b }'), contextValue })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['throws', throws(new Error('broken rule'))],
    ['rejects', async () => throws(new Error('broken rule'))()],
  ])('runs a contextual rule that %s once in an operation', async (_, broken) => {
    const fn = vi.fn(broken)
    const schema = protect({}, { fallbackRule: createRule('rule', { cache: 'contextual' })(fn), debug: true })
    const { data, errors } = await run(schema, '{ a b }')
    expect(data).toEqual({ a: null, b: null })
    expect(errors!.map((e) => e.message)).toEqual(['broken rule', 'broken rule'])
    expect(fn).toHaveBeenCalledTimes(1)
  })

  // Only GraphQL 17 can run the same validated arguments again.
  it.runIf('executeRootSelectionSet' in graphql)('does not keep a result when validated arguments run again', async () => {
    const { validateExecutionArgs, executeRootSelectionSet } = graphql as any
    const context = { active: true }
    const isActive = createRule<typeof context>('isActive', { cache: 'contextual' })((_, __, { active }) => active)
    const args = validateExecutionArgs({ schema: protect({}, { fallbackRule: isActive }), document: parse('{ a }'), contextValue: context })
    expect((await executeRootSelectionSet(args)).data).toEqual({ a: 1 })
    context.active = false
    expect((await executeRootSelectionSet(args)).data).toEqual({ a: null })
  })
})

describe('role and scope rules', () => {
  const user = { roles: ['editor'], scopes: ['read'] }

  it.each([
    [hasRoleRule('editor'), true],
    [hasRoleRule('admin'), false],
    [hasAnyRoleRule('admin', 'editor'), true],
    [hasAnyRoleRule('admin', 'owner'), false],
    [hasScopeRule('read'), true],
    [hasScopeRule('write'), false],
    [hasAnyScopeRule('write', 'read'), true],
    [hasAnyScopeRule('write', 'delete'), false],
  ])('$name', async (rule, admits) => {
    const schema = protect({}, { fallbackRule: rule })
    expect((await run(schema, '{ a }', { user })).data).toEqual({ a: admits ? 1 : null })
    expect((await run(schema, '{ a }', {})).data).toEqual({ a: null })
  })
})

it('keeps the rules through a deep merge', async () => {
  const rules = merge({}, { Query: { '*': deny, a: deny } }, { Query: { a: allow } })
  expect(rules.Query['*']).toBe(deny)
  const schema = applyPermissions(buildSchema(), rules, { fallbackRule: deny })
  expect(await execute({ schema, document: parse('{ a }') })).toEqual({ data: { a: 1 } })
  expect((await execute({ schema, document: parse('{ b }') })).errors).toHaveLength(1)
})

it('serialises the rules as their names and caches', () => {
  expect(JSON.parse(JSON.stringify({ Query: { '*': deny, a: hasRoleRule('admin') } }))).toEqual({
    Query: { '*': { name: 'deny', cache: 'no_cache' }, a: { name: 'hasRole-admin', cache: 'contextual' } },
  })
})
