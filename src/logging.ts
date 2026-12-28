import type { Logger } from '@makerx/node-common'
import { isLocalDev } from '@makerx/node-common'
import { omitBy } from 'es-toolkit/compat'
import type { ExecutionArgs, GraphQLFormattedError } from 'graphql'
import { OperationTypeNode, print } from 'graphql'
import type { ExecutionResult } from 'graphql-ws'
import type { GraphQLContext } from './context.js'
import type { DeprecatedElementUsage } from './deprecation.js'
import { collectDeprecatedElementUsage } from './deprecation.js'
import { isIntrospectionQuery } from './operation.js'
import { isNil } from './utils.js'

type LogFunction = Logger['info']
export type LoggerLogFunctions<T extends Logger> = {
  [Property in keyof T]: LogFunction
}

/**
 * Info for logging a GraphQL operation in a consistent format with the option of including any additional data.
 */
export interface GraphQLLogOperationInfo<TLogger extends Logger = Logger> extends Record<string, unknown> {
  /**
   * The message to log, defaults to 'GraphQL operation'.
   */
  message?: string
  /**
   * The timestamp when the operation started, if supplied, the duration will be logged.
   */
  started?: number
  /**
   * The type of GraphQL operation.
   */
  type?: OperationTypeNode | null
  /**
   * The name of the GraphQL operation.
   */
  operationName?: string | null
  /**
   * The formatted GraphQL query.
   */
  query?: string | null
  /**
   * The GraphQL variables.
   */
  variables?: Record<string, unknown> | null
  /**
   * The result of the GraphQL operation.
   * Generally, we don't log the data or extensions, just errors.
   */
  result?: {
    data?: Record<string, unknown> | null
    errors?: readonly GraphQLFormattedError[] | null
    extensions?: Record<string, unknown> | null
    hasNext?: boolean
  }
  /**
   * Whether the operation is an introspection query.
   */
  isIntrospectionQuery?: boolean
  /**
   * Whether the operation is part of an incremental response.
   */
  isIncrementalResponse?: boolean
  /**
   * Whether the operation is a subsequent payload of an incremental response.
   */
  isSubsequentPayload?: boolean
  /**
   * Deprecated schema elements the operation used, as returned by `collectDeprecatedElementUsage`.
   * Omitted from the log entry when empty.
   */
  deprecatedElements?: DeprecatedElementUsage[]
  /**
   * Whether a limit stopped deprecated element collection, meaning `deprecatedElements` may be
   * incomplete. Omitted from the log entry when false.
   */
  deprecatedElementsTruncated?: boolean
  /**
   * The logger to use.
   */
  logger: TLogger
  /**
   * The logger function to use, defaults to 'info'.
   */
  logLevel?: keyof LoggerLogFunctions<TLogger>
}

/**
 * Logs a GraphQL operation in a consistent format with the option of including any additional data.
 * Top level and result entries with null or undefined values will be omitted.
 */
export const logGraphQLOperation = <TLogger extends Logger = Logger>({
  message = 'GraphQL operation',
  started,
  type,
  operationName,
  query,
  variables,
  result,
  deprecatedElements,
  deprecatedElementsTruncated,
  logger,
  logLevel = 'info',
  ...rest
}: GraphQLLogOperationInfo<TLogger>) => {
  const isIntrospection = query && isIntrospectionQuery(query)
  if (isLocalDev && isIntrospection) return
  logger[logLevel as keyof Logger](
    message,
    omitBy(
      {
        type,
        operationName,
        query,
        variables: variables && Object.keys(variables).length > 0 ? variables : undefined,
        duration: started ? Date.now() - started : undefined,
        result: result ? omitBy(result, isNil) : undefined,
        isIntrospectionQuery: isIntrospection || undefined,
        deprecatedElements: deprecatedElements?.length ? deprecatedElements : undefined,
        deprecatedElementsTruncated: deprecatedElementsTruncated || undefined,
        ...omitBy(rest, isNil),
      },
      isNil,
    ),
  )
}

export const logSubscriptionOperation = <TLogger extends Logger = Logger>({
  id,
  args,
  result,
  message,
  logLevel,
  resolveLogger,
  includeDeprecatedElements,
  adjustQuery,
  adjustVariables,
}: {
  id?: string
  args: ExecutionArgs
  result?: ExecutionResult
  message?: string
  logLevel?: keyof LoggerLogFunctions<TLogger>
  resolveLogger?: (context: GraphQLContext) => TLogger
  /**
   * If true, deprecated schema elements the operation uses are collected and logged.
   */
  includeDeprecatedElements?: boolean
  /**
   * Returns the query to log in place of the printed document, e.g. without the values of sensitive input fields.
   * `null` or `undefined` leaves the query out of the entry.
   */
  adjustQuery?: (query: string, args: ExecutionArgs) => string | null | undefined
  /**
   * Returns the variables to log in place of the operation's variables, e.g. without sensitive values. Called before
   * `adjustQuery`. Return a new object: the operation still uses the one it is given. The variables are as the client
   * sent them, not coerced to their types.
   */
  adjustVariables?: (variables: Record<string, unknown>, args: ExecutionArgs) => Record<string, unknown>
}) => {
  const logger = resolveLogger
    ? resolveLogger(args.contextValue as GraphQLContext)
    : ((args.contextValue as GraphQLContext).logger as TLogger)
  if (!logger) return

  const { operationName, variableValues, document, schema } = args
  const { data, ...resultWithoutData } = result ?? {}
  const printed = print(document)
  // Decided from the printed document, because adjustQuery can change the text that logGraphQLOperation checks.
  const isIntrospection = isIntrospectionQuery(printed)
  if (isLocalDev && isIntrospection) return

  let deprecatedElements: DeprecatedElementUsage[] | undefined
  let deprecatedElementsTruncated: boolean | undefined
  if (includeDeprecatedElements) {
    try {
      const usage = collectDeprecatedElementUsage({ schema, document, operationName, variables: variableValues })
      deprecatedElements = usage.elements
      deprecatedElementsTruncated = usage.truncated
    } catch (error) {
      // Telemetry must never take down the subscription that produced it.
      logger.warn('Failed to collect deprecated schema element usage', { error, operationName })
    }
  }

  let query: string | null | undefined
  let variables: Record<string, unknown> | null | undefined
  try {
    variables = adjustVariables && variableValues ? adjustVariables(variableValues, args) : variableValues
    query = adjustQuery ? adjustQuery(printed, args) : printed
  } catch (error) {
    // The entry leaves out the query and the variables rather than log the values the adjustment was meant to remove.
    logger.warn('Failed to adjust the subscription operation log entry', { error, operationName })
    query = undefined
    variables = undefined
  }

  logGraphQLOperation({
    message,
    type: OperationTypeNode.SUBSCRIPTION,
    subscriptionId: id,
    operationName,
    query,
    variables,
    isIntrospectionQuery: isIntrospection || undefined,
    result: resultWithoutData,
    deprecatedElements,
    deprecatedElementsTruncated,
    logger,
    logLevel,
  })
}
