import type { GraphQLResolveInfo, GraphQLSchema } from 'graphql'
import { isObjectType } from 'graphql'
import type { GraphQLContext } from './context.js'
import { wrapFields } from './field-middleware.js'
import type { Primitive } from './type-utils.js'
import { unauthorisedError } from './unauthorised.js'

type MaybePromise<T> = T | Promise<T>

/** `true` admits. An error, or a string, refuses with that error. `false` refuses with the fallback error. */
export type RuleResult = boolean | string | Error

export type RuleFunction<TContext, TParent, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo,
) => MaybePromise<RuleResult>

export type RuleOptions = {
  /** `contextual` runs the rule once for each operation, or each event of a subscription. Defaults to `no_cache`. */
  cache?: 'contextual' | 'no_cache'
}

const evaluate = Symbol('evaluate')

/** Decides whether a caller may read a field. It serialises as its name and cache, so a snapshot shows the policy. */
export type ShieldRule = {
  readonly name: string
  readonly cache: 'contextual' | 'no_cache'
  readonly [evaluate]: RuleFunction<any, any, any>
}

/** A class, because a deep merge such as `lodash.merge` copies a plain object without its symbol key. */
class Rule implements ShieldRule {
  readonly name: string
  readonly cache: ShieldRule['cache']
  readonly [evaluate]: RuleFunction<any, any, any>

  constructor(name: string, cache: ShieldRule['cache'], fn: RuleFunction<any, any, any>) {
    this.name = name
    this.cache = cache
    this[evaluate] = (parent, args, context, info) => {
      const results = cache === 'contextual' ? resultsOf(context, info) : undefined
      if (!results) return fn(parent, args, context, info)
      let result = results.get(this)
      if (result === undefined) {
        result = fn(parent, args, context, info)
        results.set(this, result)
      }
      return result
    }
  }
}

const isRule = (value: unknown): value is ShieldRule => typeof value === 'object' && value !== null && evaluate in value

const isPromise = <T>(value: MaybePromise<T>): value is Promise<T> => typeof (value as Promise<T> | undefined)?.then === 'function'

type Results = Map<ShieldRule, MaybePromise<RuleResult>>

const contexts = new WeakMap<object, WeakMap<object, Results>>()

/**
 * The results of the contextual rules for one run of an operation.
 *
 * graphql-js makes one `variableValues` object each time it runs an operation, so two operations that share a context do not
 * share results. GraphQL 17 keeps that object for all events of a subscription. An event has its own path object for the root
 * field, whatever its payload, so that is the key in a subscription.
 */
function resultsOf(context: unknown, info: GraphQLResolveInfo): Results | undefined {
  if (typeof context !== 'object' || context === null) return undefined
  let root = info.path
  while (root.prev) root = root.prev
  const run = info.operation.operation === 'subscription' ? root : info.variableValues
  let runs = contexts.get(context)
  if (!runs) contexts.set(context, (runs = new WeakMap()))
  let results = runs.get(run)
  if (!results) runs.set(run, (results = new Map()))
  return results
}

/**
 * Usage: `createRule<GraphQLContext>('isUser')((parent, args, ctx) => ctx.user !== undefined)`
 * @param name The name of the rule in a snapshot of the policy.
 */
export const createRule =
  <TContext, TParent = unknown, TArgs = unknown>(name: string, { cache = 'no_cache' }: RuleOptions = {}) =>
  (fn: RuleFunction<TContext, TParent, TArgs>): ShieldRule =>
    new Rule(name, cache, fn)

/** Admits every caller. */
export const allow = createRule('allow')(() => true)

/** Refuses every caller. */
export const deny = createRule('deny')(() => false)

export type ShieldOptions = {
  /** The rule of each field that the policy does not list. */
  fallbackRule: ShieldRule
  /** The error of a refused field. Defaults to {@link unauthorisedError}. */
  fallbackError?: Error
  /** Returns the error that a rule throws, in place of `fallbackError`. */
  debug?: boolean
}

type RuleTree = Record<string, ShieldRule | Record<string, ShieldRule | undefined> | undefined>

function assertRulesMatchSchema(schema: GraphQLSchema, rules: RuleTree) {
  for (const [typeName, entry] of Object.entries(rules)) {
    const type = schema.getType(typeName)
    if (!isObjectType(type)) throw new Error(`The rules name ${typeName}, which is not an object type of the schema`)
    if (isRule(entry)) continue
    if (!entry) throw new Error(`The rules have no rule for ${typeName}`)
    for (const [field, rule] of Object.entries(entry)) {
      if (field !== '*' && !Object.hasOwn(type.getFields(), field)) throw new Error(`The rules name an unknown field: ${typeName}.${field}`)
      if (!isRule(rule)) throw new Error(`The rules have no rule for ${typeName}.${field}`)
    }
  }
}

function findRule(rules: RuleTree, typeName: string, field: string): ShieldRule | undefined {
  const entry = Object.hasOwn(rules, typeName) ? rules[typeName] : undefined
  if (!entry || isRule(entry)) return entry
  return Object.hasOwn(entry, field) ? entry[field] : entry['*']
}

/**
 * Returns a copy of the schema that checks the rule of each field before the field resolves or subscribes.
 *
 * A field uses its own rule, then the `'*'` rule of its type, then `fallbackRule`. A rule that throws refuses the field. An
 * error that a resolver throws passes through.
 * @throws When the rules name a type or a field that the schema does not have, or when a listed field has no rule.
 *
 * Usage:
 * import { Resolvers } from '../generated/types'
 *
 * const isCoordinator = hasRoleRule(UserRoles.Coordinator)
 * const isAuthorisedUser = hasAnyRoleRule(UserRoles.Coordinator, UserRoles.SystemAdmin)
 *
 * const schema = applyPermissions<Resolvers>(
 *   makeExecutableSchema({...}),
 *   { Mutation: { '*': isCoordinator } },
 *   { fallbackRule: isAuthorisedUser },
 * )
 */
export function applyPermissions<TRootResolvers>(
  schema: GraphQLSchema,
  rules: ShieldSchema<TRootResolvers>,
  { fallbackRule, fallbackError = unauthorisedError(), debug = false }: ShieldOptions,
): GraphQLSchema {
  const tree = rules as RuleTree
  if (!isRule(fallbackRule)) throw new Error('fallbackRule is not a rule')
  assertRulesMatchSchema(schema, tree)
  const refuse = (error: unknown): never => {
    throw debug ? error : fallbackError
  }
  return wrapFields(schema, (typeName, field) => {
    const rule = findRule(tree, typeName, field) ?? fallbackRule
    if (rule === allow) return undefined
    return (resolve, parent, args, context, info) => {
      const settle = (result: RuleResult) => {
        if (result === true) return resolve(parent, args, context, info)
        if (result instanceof Error) throw result
        if (typeof result === 'string' && result) throw unauthorisedError(result)
        throw fallbackError
      }
      let result: MaybePromise<RuleResult>
      try {
        result = rule[evaluate](parent, args, context, info)
      } catch (error) {
        return refuse(error)
      }
      // `refuse` handles only the rejection of the rule. An error of the resolver, inside `settle`, passes through.
      return isPromise(result) ? result.then(settle, refuse) : settle(result)
    }
  })
}

/**
 * A shield rule tree typed against a resolver map (typically your generated `Resolvers` type).
 *
 * Mirrors the shape of `TResolver` so each type/field can be assigned a {@link ShieldRule}.
 * Object levels may also include a `'*'` key — a fallback rule applied to any field at that
 * level that doesn't have an explicit rule. Leaf (primitive) positions collapse to a single
 * {@link ShieldRule}.
 *
 * Usage:
 *
 * const schema: ShieldSchema<Resolvers> = {
 *   Query: {
 *     '*': isAuthorisedUser,
 *     publicThing: allow,
 *   },
 *   Mutation: { createUser: isCoordinator },
 * }
 */
export type ShieldSchema<TResolver> = TResolver extends Primitive
  ? ShieldRule
  : {
      [key in keyof TResolver]?: ShieldSchema<TResolver[key]> | ShieldRule
    } & {
      '*'?: ShieldRule
    }

/**
 * Shield rule that passes when the current user has the given role.
 * @param role The role the user must have on `ctx.user.roles`.
 * @param ruleName Optional override for the rule's name. Defaults to `hasRole-${role}`.
 */
export function hasRoleRule(role: string, ruleName?: string): ShieldRule {
  return createRule<GraphQLContext>(ruleName ?? `hasRole-${role}`, { cache: 'contextual' })(
    (_, __, { user }) => user?.roles.includes(role) === true,
  )
}

/**
 * Shield rule that passes when the current user has at least one of the given roles.
 * Rule name is derived from the roles; use {@link hasAnyRoleRuleWithName} to supply your own.
 * @param roles The set of roles, any of which satisfies the rule.
 */
export function hasAnyRoleRule(...roles: string[]): ShieldRule {
  return hasAnyRoleRuleWithName(`hasAnyRole-${roles.join(',')}`, ...roles)
}

/**
 * Shield rule that passes when the current user has at least one of the given roles, with an explicit rule name.
 * Prefer this over {@link hasAnyRoleRule} when the role list is large or dynamic and you want a stable name in a snapshot.
 * @param roles The set of roles, any of which satisfies the rule.
 */
export function hasAnyRoleRuleWithName(ruleName: string, ...roles: string[]): ShieldRule {
  return createRule<GraphQLContext>(ruleName, { cache: 'contextual' })((_, __, { user }) => {
    return user?.roles.some((role: string) => roles.includes(role)) === true
  })
}

/**
 * Shield rule that passes when the current user has the given scope.
 * @param scope The scope the user must have on `ctx.user.scopes`.
 */
export function hasScopeRule(scope: string): ShieldRule {
  return createRule<GraphQLContext>(`hasScope-${scope}`, { cache: 'contextual' })(
    (_, __, { user }) => user?.scopes.includes(scope) === true,
  )
}

/**
 * Shield rule that passes when the current user has at least one of the given scopes.
 * @param scopes The set of scopes, any of which satisfies the rule.
 */
export function hasAnyScopeRule(...scopes: string[]): ShieldRule {
  return createRule<GraphQLContext>(`hasAnyScope-${scopes.join(',')}`, { cache: 'contextual' })(
    (_, __, { user }) => user?.scopes.some((scope: string) => scopes.includes(scope)) === true,
  )
}
