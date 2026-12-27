import type { Logger } from '@makerx/node-common'
import { pick } from 'es-toolkit/compat'
import { getOperationAST, GraphQLError, parse, type DocumentNode, type ExecutionArgs, type GraphQLSchema } from 'graphql'
import { CloseCode, type SubscribePayload } from 'graphql-ws'
import { useServer } from 'graphql-ws/use/ws'
import type { Server } from 'http'
import { WebSocketServer, type WebSocket } from 'ws'
import type { GraphQLContext, JwtPayload } from '../context.js'
import { logSubscriptionOperation } from '../logging.js'
import type { CreateSubscriptionContext, ExtractSubscriptionToken } from './context.js'
import { defaultExtractSubscriptionToken, getHost } from './utils.js'

// The longest delay setTimeout accepts. A connection that ends later than this is timed in steps.
const maxTimeoutMs = 2 ** 31 - 1

// What onSubscribe returns for an operation it refuses, so onError can tell a refusal from a real error.
class SubscriptionRefusedError extends GraphQLError {
  constructor(message = 'Forbidden', code = 'FORBIDDEN') {
    super(message, { extensions: { code } })
  }
}

// The parsed query, or the syntax error that refuses it. graphql-ws parses the query again when onSubscribe returns
// nothing, and does not catch a syntax error: its ws handler writes the error with console.error and closes the
// connection with 4500, with the error message as the reason outside production. The message can quote the query.
const parseQuery = (query: string): DocumentNode | GraphQLError => {
  try {
    return parse(query)
  } catch (error) {
    if (error instanceof GraphQLError) return error
    throw error
  }
}

export function useSubscriptionsServer<TLogger extends Logger = Logger>({
  schema,
  httpServer,
  createSubscriptionContext,
  logger,
  operationLogLevel = 'info',
  path = '/graphql',
  verifyToken,
  extractToken = defaultExtractSubscriptionToken,
  requireAuth,
  jwtClaimsToLog = ['oid', 'iss'],
  resolveSubscriptionOperationLogger,
  includeDeprecatedElements,
  connectionExpiry,
  keepAlive = 12_000,
  allowQueriesAndMutations = false,
  adjustQuery,
  adjustVariables,
  adjustErrors,
}: {
  schema: GraphQLSchema
  httpServer: Server
  createSubscriptionContext: CreateSubscriptionContext
  logger: TLogger
  operationLogLevel?: keyof TLogger
  path?: string
  verifyToken?: (host: string, token: string) => Promise<JwtPayload>
  /**
   * Returns the token to pass to `verifyToken`, e.g. from a JWT assertion header that a proxy adds
   * to the connect request. Defaults to the bearer token in the `authorization` or `Authorization`
   * connection parameter. Pass the same function to `createSubscriptionContextFactory`.
   */
  extractToken?: ExtractSubscriptionToken
  requireAuth?: boolean
  jwtClaimsToLog?: string[]
  resolveSubscriptionOperationLogger?: (context: GraphQLContext) => TLogger
  /**
   * If true, deprecated schema elements a subscription uses are collected and logged when it is
   * established. Not collected per emitted payload: the usage is a property of the operation.
   */
  includeDeprecatedElements?: boolean
  /**
   * Returns the time a connection ends, in milliseconds since the epoch, from the claims `verifyToken`
   * returned when it was established. `undefined` keeps the default behaviour below.
   *
   * When it returns a time:
   * - A time already past refuses the connection with `4403 Forbidden`, as an invalid token does.
   * - Otherwise at that time the connection is closed with `4403`, which ends every subscription
   *   running on it.
   * - Until then the client may subscribe again on the connection, and the token is not verified
   *   again: it was verified when the connection was established, and it cannot change for the life
   *   of the connection.
   *
   * To end a connection when its token expires: `(claims) => (claims.exp === undefined ? undefined : claims.exp * 1000)`.
   * When the token is short-lived proof of a longer session, such as an assertion that a proxy adds to
   * the upgrade request, a later time keeps subscriptions from being cut off every few minutes:
   * `(claims) => (claims.iat === undefined ? undefined : (claims.iat + 3600) * 1000)`. A connection then
   * outlives its token, so a revoked session is noticed only when the connection ends.
   *
   * By default a connection has no set end. Its token is verified again each time the client
   * subscribes, and a token that no longer verifies closes the connection with `4403` then.
   * Subscriptions already running continue until that happens.
   *
   * graphql-ws clients retry `4403` by default, but a retry succeeds only with a fresh token: the
   * client's `connectionParams` must be a function that returns a current token, or the upgrade
   * request must be authenticated afresh (by a cookie and a proxy, for example). A client that sends
   * the same expired token fails again until its `retryAttempts` run out, and its subscriptions then
   * end with an error.
   */
  connectionExpiry?: (claims: JwtPayload) => number | undefined
  /**
   * Milliseconds between the server's websocket pings. A connection that has not answered a ping by
   * the time the next one is due is terminated. `0` turns the pings off. Defaults to graphql-ws's 12
   * seconds.
   */
  keepAlive?: number
  /**
   * If true, the server also runs query and mutation operations. By default it runs only
   * subscription operations, and refuses the others with a `BAD_REQUEST` error. The connection
   * stays open.
   *
   * Queries and mutations sent over the websocket do not go through the HTTP request pipeline, so
   * they bypass its checks (middleware, Apollo Server plugins, rate limits and similar). Set this
   * only when the websocket path applies the same checks.
   */
  allowQueriesAndMutations?: boolean
  /**
   * Returns the query to write to the operation log in place of the printed document, e.g. without the values of
   * sensitive input fields. The same option of `graphqlOperationLoggingPlugin` does this for the HTTP operation log.
   */
  adjustQuery?: (query: string, args: ExecutionArgs) => string | null | undefined
  /**
   * Returns the variables to write to the operation log, e.g. without sensitive values. Called before `adjustQuery`.
   * Return a new object: the operation still uses the one it is given. The variables are as the client sent them, not
   * coerced to their types. The same option of `graphqlOperationLoggingPlugin` does this for the HTTP operation log.
   *
   * When `adjustQuery` or `adjustVariables` throws, the entry leaves out the query and the variables.
   */
  adjustVariables?: (variables: Record<string, unknown>, args: ExecutionArgs) => Record<string, unknown>
  /**
   * Returns the errors to log and to send to the client in place of an operation's errors, e.g. with shorter messages
   * that do not quote a value of the request. `operation` is the operation as the client sent it.
   *
   * Covers a query that does not parse or validate, the errors of each result, such as a variable that cannot be
   * coerced, and an error that the subscription throws. Not called for an operation the server refuses.
   *
   * When it throws, or returns no errors, which graphql-ws cannot send, the operation gets one error with a fixed
   * message.
   */
  adjustErrors?: (errors: readonly GraphQLError[], operation: SubscribePayload) => readonly GraphQLError[]
}) {
  if (requireAuth && !verifyToken) throw new Error('verifyToken must be supplied when requireAuth is true')

  const wsServer = new WebSocketServer({
    server: httpServer,
    path,
  })

  // When each connection ends, for the connections that connectionExpiry gave a time.
  const connectionEnds = new WeakMap<WebSocket, number>()

  const endConnectionAt = (socket: WebSocket, endsAt: number, claims: JwtPayload) => {
    // A client that went away while its token was being verified has already closed the socket.
    if (socket.readyState !== socket.OPEN) return
    connectionEnds.set(socket, endsAt)
    let timer: NodeJS.Timeout | undefined
    // The socket's own close event, not graphql-ws's onClose, which waits for every subscription on the connection to
    // return. A subscription waiting for its next event can hold that up indefinitely.
    socket.once('close', () => clearTimeout(timer))
    const schedule = () => {
      const remaining = endsAt - Date.now()
      timer = setTimeout(
        () => {
          if (remaining > maxTimeoutMs) return schedule()
          if (socket.readyState !== socket.OPEN) return
          logger.info('Subscription connection expired', { claims: pick(claims, jwtClaimsToLog) })
          socket.close(CloseCode.Forbidden, 'Forbidden')
        },
        Math.min(Math.max(remaining, 0), maxTimeoutMs),
      )
      timer.unref()
    }
    schedule()
  }

  // The errors to log and send in place of an operation's errors.
  const adjustedErrors = (errors: readonly GraphQLError[], payload: SubscribePayload): readonly GraphQLError[] => {
    if (!adjustErrors) return errors
    try {
      const adjusted = adjustErrors(errors, payload)
      if (adjusted.length) return adjusted
    } catch (error) {
      logger.warn('Failed to adjust the errors of a subscription operation', { error, operationName: payload.operationName })
    }
    // Not the errors as they were: they may hold the values that adjustErrors removes.
    return [new GraphQLError('The operation failed', { extensions: { code: 'INTERNAL_SERVER_ERROR' } })]
  }

  // Closes the connection, and keeps graphql-ws from running the operation: it would run it after the
  // close if onSubscribe returned nothing.
  const refuse = (socket: WebSocket) => {
    socket.close(CloseCode.Forbidden, 'Forbidden')
    return [new SubscriptionRefusedError()]
  }

  return useServer(
    {
      schema,
      onError(_ctx, id, payload, errors) {
        // A refusal is already logged, and is not a server error.
        if (errors.every((error) => error instanceof SubscriptionRefusedError)) return
        const adjusted = adjustedErrors(errors, payload)
        logger.error('GraphQL subscriptions server error', { id, errors: adjusted })
        return adjustErrors ? adjusted.map((error) => error.toJSON()) : undefined
      },
      onConnect: async (ctx) => {
        const connectionEstablished = 'Subscription connection established'
        if (!verifyToken) {
          logger.info(connectionEstablished)
          return true
        }

        const token = extractToken({ connectRequest: ctx.extra.request, connectionParams: ctx.connectionParams })
        if (!token) {
          if (requireAuth) {
            logger.error('No auth token was supplied with the websocket connection')
            return false
          }
          logger.info(connectionEstablished)
          return true
        }

        let claims: JwtPayload
        try {
          claims = await verifyToken(getHost(ctx.extra.request), token)
        } catch (error) {
          logger.error('Failed to verify subscription connection auth token', { error })
          return false
        }

        let endsAt: number | undefined
        try {
          endsAt = connectionExpiry?.(claims)
        } catch (error) {
          logger.error('Failed to compute subscription connection expiry', { claims: pick(claims, jwtClaimsToLog), error })
          return false
        }
        // Refused before the connection is acknowledged: an acknowledged connection resets a graphql-ws
        // client's retry count, so closing it at once would have the client reconnect without end.
        if (endsAt !== undefined && !(endsAt > Date.now())) {
          logger.warn('Subscription connection has already expired', { claims: pick(claims, jwtClaimsToLog) })
          return false
        }

        ctx.extra.claims = claims as unknown as undefined
        logger.info(connectionEstablished, {
          claims: pick(claims, jwtClaimsToLog),
        })
        if (endsAt !== undefined) endConnectionAt(ctx.extra.socket, endsAt, claims)
        return true
      },
      onSubscribe: async (ctx, _id, payload) => {
        // Returns the errors that refuse the operation, or undefined when the connection may run it.
        const authorise = async () => {
          if (!verifyToken) return
          const endsAt = connectionEnds.get(ctx.extra.socket)
          if (endsAt !== undefined) {
            // The token stands for the life connectionExpiry gave the connection. This covers an operation that
            // arrives before the timer closes the connection.
            if (Date.now() < endsAt) return
            logger.warn('Subscription connection has expired', { claims: pick(ctx.extra.claims, jwtClaimsToLog) })
            return refuse(ctx.extra.socket)
          }
          const token = extractToken({ connectRequest: ctx.extra.request, connectionParams: ctx.connectionParams })
          if (!token) {
            if (requireAuth) {
              logger.error('No auth token was supplied with the websocket connection')
              return refuse(ctx.extra.socket)
            }
            return
          }
          try {
            await verifyToken(getHost(ctx.extra.request), token)
          } catch (error) {
            logger.warn('Subscription connection auth token is no longer valid', { claims: pick(ctx.extra.claims, jwtClaimsToLog), error })
            return refuse(ctx.extra.socket)
          }
        }
        const refused = await authorise()
        if (refused) return refused
        const document = parseQuery(payload.query)
        if (document instanceof GraphQLError) return [document]
        if (allowQueriesAndMutations) return
        // An operationName that selects no operation is left for graphql-ws to report.
        const operationType = getOperationAST(document, payload.operationName)?.operation
        if (operationType === undefined || operationType === 'subscription') return
        logger.warn('Subscription connection refused a non-subscription operation', {
          operationType,
          operationName: payload.operationName,
          claims: pick(ctx.extra.claims, jwtClaimsToLog),
        })
        return [new SubscriptionRefusedError(`Only subscription operations are allowed, not ${operationType} operations`, 'BAD_REQUEST')]
      },
      onDisconnect({ extra: { claims } }) {
        logger.info('Subscription connection disconnected', { claims: pick(claims, jwtClaimsToLog) })
      },
      context: async (ctx) => {
        return createSubscriptionContext({
          connectRequest: ctx.extra.request,
          connectionParams: ctx.connectionParams,
          claims: ctx.extra.claims as JwtPayload | undefined,
        })
      },
      onOperation(_ctx, id, _payload, args) {
        logSubscriptionOperation({
          id,
          args,
          logLevel: operationLogLevel,
          resolveLogger: resolveSubscriptionOperationLogger,
          includeDeprecatedElements,
          adjustQuery,
          adjustVariables,
        })
      },
      onNext(_ctx, id, payload, args, result) {
        const errors = adjustErrors && result.errors?.length ? adjustedErrors(result.errors, payload) : undefined
        logSubscriptionOperation({
          id,
          args,
          logLevel: operationLogLevel,
          result: errors ? { ...result, errors } : result,
          resolveLogger: resolveSubscriptionOperationLogger,
          adjustQuery,
          adjustVariables,
        })
        return errors ? { ...result, errors: errors.map((error) => error.toJSON()) } : undefined
      },
    },
    wsServer,
    keepAlive,
  )
}
