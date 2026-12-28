import { mapSchema, MapperKind } from '@graphql-tools/utils'
import type { GraphQLFieldResolver, GraphQLResolveInfo, GraphQLSchema } from 'graphql'
import { defaultFieldResolver, isIntrospectionType, isObjectType } from 'graphql'

/** Runs around a field. It calls `resolve` to go on, or throws to refuse. */
export type FieldMiddleware<TContext = any, TParent = any, TArgs = any> = (
  resolve: GraphQLFieldResolver<TParent, TContext, TArgs>,
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo,
) => unknown

/** Middleware for each object type, by name. */
export type FieldMiddlewareMap<TContext = any> = Record<string, FieldMiddleware<TContext>>

/**
 * Returns a copy of the schema that wraps `resolve` and `subscribe` of each field that `select` picks.
 *
 * A field with no resolver gets the default resolver of graphql-js, so a custom `fieldResolver` or `subscribeFieldResolver` of
 * the executor does not apply to a wrapped field.
 */
export function wrapFields(schema: GraphQLSchema, select: (type: string, field: string) => FieldMiddleware | undefined): GraphQLSchema {
  const subscriptionType = schema.getSubscriptionType()?.name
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
        ...(type === subscriptionType && { subscribe: wrap(config.subscribe ?? defaultFieldResolver) }),
      }
    },
  })
}

/** Wraps every field, or every field of the named types. */
export function applyFieldMiddleware(schema: GraphQLSchema, middleware: FieldMiddleware | FieldMiddlewareMap): GraphQLSchema {
  if (typeof middleware === 'function') return wrapFields(schema, () => middleware)
  for (const [type, value] of Object.entries(middleware)) {
    const schemaType = schema.getType(type)
    if (!isObjectType(schemaType)) throw new Error(`The middleware names ${type}, which is not an object type of the schema`)
    if (isIntrospectionType(schemaType)) throw new Error(`The middleware names ${type}, but it cannot run on an introspection type`)
    if (typeof value !== 'function') throw new Error(`The middleware of ${type} is not a function`)
  }
  return wrapFields(schema, (type) => (Object.hasOwn(middleware, type) ? middleware[type] : undefined))
}
