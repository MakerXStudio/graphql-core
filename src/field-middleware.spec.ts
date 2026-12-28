import { makeExecutableSchema } from '@graphql-tools/schema'
import type { ExecutionResult } from 'graphql'
import { execute, parse, subscribe } from 'graphql'
import { describe, expect, it } from 'vitest'
import type { FieldMiddleware } from './field-middleware.js'
import { applyFieldMiddleware } from './field-middleware.js'

const schema = makeExecutableSchema({
  typeDefs: 'type Query { item: Item } type Item { id: Int } type Subscription { tick: Int }',
  resolvers: {
    Query: { item: () => ({ id: 1 }) },
    Subscription: {
      tick: {
        subscribe: async function* () {
          yield { tick: 1 }
        },
      },
    },
  },
})

const record =
  (calls: string[], label = ''): FieldMiddleware =>
  (resolve, parent, args, context, info) => {
    calls.push(`${label}${info.parentType.name}.${info.fieldName}`)
    return resolve(parent, args, context, info)
  }

describe('applyFieldMiddleware', () => {
  it('wraps every field, with or without a resolver', async () => {
    const calls: string[] = []
    const result = await execute({ schema: applyFieldMiddleware(schema, record(calls)), document: parse('{ item { id } }') })
    expect(result.data).toEqual({ item: { id: 1 } })
    expect(calls).toEqual(['Query.item', 'Item.id'])
  })

  it('wraps only the types that the map names', async () => {
    const calls: string[] = []
    await execute({ schema: applyFieldMiddleware(schema, { Item: record(calls) }), document: parse('{ item { id } }') })
    expect(calls).toEqual(['Item.id'])
  })

  it('runs the middleware that was applied last first', async () => {
    const calls: string[] = []
    const inner = applyFieldMiddleware(schema, { Query: record(calls, 'inner ') })
    await execute({ schema: applyFieldMiddleware(inner, { Query: record(calls, 'outer ') }), document: parse('{ item { id } }') })
    expect(calls).toEqual(['outer Query.item', 'inner Query.item'])
  })

  it('runs at subscribe and for each event', async () => {
    const calls: string[] = []
    const events = (await subscribe({
      schema: applyFieldMiddleware(schema, record(calls)),
      document: parse('subscription { tick }'),
    })) as AsyncGenerator<ExecutionResult>
    expect(calls).toEqual(['Subscription.tick'])
    expect((await events.next()).value.data).toEqual({ tick: 1 })
    expect(calls).toEqual(['Subscription.tick', 'Subscription.tick'])
  })

  it('throws for a type that the schema does not have', () => {
    expect(() => applyFieldMiddleware(schema, { Nope: record([]) })).toThrow('Nope')
  })

  it('throws for an introspection type', () => {
    expect(() => applyFieldMiddleware(schema, { __Type: record([]) })).toThrow('__Type')
  })

  it('types the arguments that the middleware passes on', async () => {
    const source = makeExecutableSchema({
      typeDefs: 'type Query { double(n: Int!): Int }',
      resolvers: { Query: { double: (_: unknown, { n }: { n: number }) => n * 2 } },
    })
    const addOne: FieldMiddleware<unknown, unknown, { n: number }> = (resolve, parent, args, context, info) => {
      // @ts-expect-error `n` is required.
      const wrong: Parameters<typeof resolve>[1] = {}
      return resolve(parent, { ...wrong, n: args.n + 1 }, context, info)
    }
    const result = await execute({ schema: applyFieldMiddleware(source, { Query: addOne }), document: parse('{ double(n: 1) }') })
    expect(result.data).toEqual({ double: 4 })
  })

  it('throws for a type that is not an object type, and for a type with no middleware', () => {
    const withInterface = makeExecutableSchema({ typeDefs: 'interface Node { id: Int } type Query implements Node { id: Int }' })
    expect(() => applyFieldMiddleware(withInterface, { Node: record([]) })).toThrow('Node')
    expect(() => applyFieldMiddleware(schema, { Item: undefined as unknown as FieldMiddleware })).toThrow('Item')
  })
})
