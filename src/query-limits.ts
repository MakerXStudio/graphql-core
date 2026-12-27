import type { ASTNode, ValidationRule } from 'graphql'
import { GraphQLError, Kind } from 'graphql'

type Counts = { aliases: number; directives: number; depth: number }

export type QueryLimitName = 'Aliases' | 'Directives' | 'Query depth'

export type QueryLimitOptions = {
  maxAliases: number
  maxDirectives: number
  maxDepth: number
  /** Puts the limit and the count in the message. Defaults to `true`. */
  exposeLimits?: boolean
  /** Runs for each limit that an operation exceeds, for example to write a log entry. */
  onReject?: (limit: QueryLimitName, max: number, found: number) => void
}

/**
 * A validation rule that refuses an operation over a limit. The counts include the fragments that an operation spreads.
 *
 * Each fragment is counted once and its counts are reused, so fragments that spread each other do not make the check slow.
 * An alias of `__typename` counts as any other alias does. The selections in `__schema` do not count towards the depth.
 */
export const queryLimitsRule =
  ({ maxAliases, maxDirectives, maxDepth, exposeLimits = true, onReject }: QueryLimitOptions): ValidationRule =>
  (context) => {
    const fragments = new Map<string, Counts>()
    const countFragment = (name: string): Counts => {
      const known = fragments.get(name)
      if (known) return known
      const none = { aliases: 0, directives: 0, depth: 0 }
      // Set first, so a cycle ends. GraphQL refuses the cycle with its own error.
      fragments.set(name, none)
      const fragment = context.getFragment(name)
      const counts = fragment ? count(fragment) : none
      fragments.set(name, counts)
      return counts
    }
    const count = (node: ASTNode): Counts => {
      const total: Counts = {
        aliases: node.kind === Kind.FIELD && node.alias ? 1 : 0,
        directives: 'directives' in node ? (node.directives?.length ?? 0) : 0,
        depth: 0,
      }
      const children =
        node.kind === Kind.FRAGMENT_SPREAD
          ? [countFragment(node.name.value)]
          : (('selectionSet' in node && node.selectionSet?.selections) || []).map((child) => {
              const counts = count(child)
              return child.kind === Kind.FIELD && child.name.value === '__schema' ? { ...counts, depth: -1 } : counts
            })
      for (const child of children) {
        total.aliases += child.aliases
        total.directives += child.directives
        total.depth = Math.max(total.depth, 1 + child.depth)
      }
      return total
    }
    return {
      OperationDefinition(operation) {
        const found = count(operation)
        const check = (name: QueryLimitName, max: number, value: number) => {
          if (value <= max) return
          onReject?.(name, max, value)
          const message = exposeLimits ? `${name} limit of ${max} exceeded, found ${value}.` : `${name} limit exceeded.`
          context.reportError(new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } }))
        }
        check('Aliases', maxAliases, found.aliases)
        check('Directives', maxDirectives, found.directives)
        check('Query depth', maxDepth, found.depth)
      },
    }
  }
