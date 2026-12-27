import { mapSchema, MapperKind } from '@graphql-tools/utils'
import type { GraphQLFieldResolver, GraphQLResolveInfo, GraphQLSchema } from 'graphql'
import { defaultFieldResolver } from 'graphql'

/** Runs around a field. It calls `resolve` to go on, or throws to refuse. */
export type FieldMiddleware<TContext = any, TParent = any, TArgs = any> = (
  resolve: GraphQLFieldResolver<TParent, TContext>,
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo,
) => unknown

/** Middleware for each object type, by name. */
export type FieldMiddlewareMap<TContext = any> = Record<string, FieldMiddleware<TContext>>

/** Returns a copy of the schema that wraps `resolve` and `subscribe` of each field that `select` picks. */
export function wrapFields(schema: GraphQLSchema, select: (type: string, field: string) => FieldMiddleware | undefined): GraphQLSchema {
  return mapSchema(schema, {
    [MapperKind.OBJECT_FIELD]: (config, field, type) => {
      const middleware = select(type, field)
      if (!middleware) return config
      const wrap =
        (next: GraphQLFieldResolver<any, any>): GraphQLFieldResolver<any, any> =>
        (parent, args, context, info) =>
          middleware(next, parent, args, context, info)
      return {
        ...config,
        resolve: wrap(config.resolve ?? defaultFieldResolver),
        ...(config.subscribe && { subscribe: wrap(config.subscribe) }),
      }
    },
  })
}

/** Wraps every field, or every field of the named types. */
export function applyFieldMiddleware(schema: GraphQLSchema, middleware: FieldMiddleware | FieldMiddlewareMap): GraphQLSchema {
  if (typeof middleware === 'function') return wrapFields(schema, () => middleware)
  for (const type of Object.keys(middleware)) if (!schema.getType(type)) throw new Error(`The middleware names an unknown type: ${type}`)
  return wrapFields(schema, (type) => (Object.hasOwn(middleware, type) ? middleware[type] : undefined))
}
