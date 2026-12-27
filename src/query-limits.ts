import type { ASTNode, ExecutableDefinitionNode, ValidationRule } from 'graphql'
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
 * An alias of `__typename` counts as any other alias does. The selections in `__schema` do not count towards the depth. An
 * inline fragment adds one level of depth, and a fragment spread adds two.
 */
export const queryLimitsRule =
  ({ maxAliases, maxDirectives, maxDepth, exposeLimits = true, onReject }: QueryLimitOptions): ValidationRule =>
  (context) => {
    const fragments = new Map<string, Counts>()
    const started = new Set<string>()
    // Counts each fragment after the fragments that it spreads. It uses a stack of its own, because a recursive call for each
    // fragment of a long chain overflows the call stack.
    const countFragments = (operation: ExecutableDefinitionNode) => {
      const stack: { definition: ExecutableDefinitionNode; ready: boolean }[] = [{ definition: operation, ready: false }]
      for (let entry = stack.pop(); entry; entry = stack.pop()) {
        const { definition, ready } = entry
        if (definition.kind === Kind.FRAGMENT_DEFINITION) {
          const name = definition.name.value
          if (ready) {
            fragments.set(name, count(definition))
            continue
          }
          if (started.has(name)) continue
          started.add(name)
          stack.push({ definition, ready: true })
        }
        for (const spread of context.getFragmentSpreads(definition.selectionSet)) {
          const fragment = context.getFragment(spread.name.value)
          if (fragment) stack.push({ definition: fragment, ready: false })
        }
      }
    }
    const count = (node: ASTNode): Counts => {
      const total: Counts = {
        aliases: node.kind === Kind.FIELD && node.alias ? 1 : 0,
        directives: 'directives' in node ? (node.directives?.length ?? 0) : 0,
        depth: 0,
      }
      // GraphQL refuses an unknown fragment, and a fragment that spreads itself, with its own error.
      const none = { aliases: 0, directives: 0, depth: 0 }
      const children =
        node.kind === Kind.FRAGMENT_SPREAD
          ? [fragments.get(node.name.value) ?? none]
          : (('selectionSet' in node && node.selectionSet?.selections) || []).map((child) => {
              const counts = count(child)
              return child.kind === Kind.FIELD && child.name.value === '__schema' ? { ...counts, depth: -1 } : counts
            })
      for (const variable of ('variableDefinitions' in node && node.variableDefinitions) || [])
        total.directives += variable.directives?.length ?? 0
      for (const child of children) {
        total.aliases += child.aliases
        total.directives += child.directives
        total.depth = Math.max(total.depth, 1 + child.depth)
      }
      return total
    }
    return {
      OperationDefinition(operation) {
        countFragments(operation)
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
