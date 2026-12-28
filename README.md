# GraphQL Core

A set of core GraphQL utilities that MakerX uses to build GraphQL APIs.

These utilities avoid dependencies on any particular GraphQL server or logging implementation, providing a standard set of behaviours to use across varying implementations.

Note: See explanation on \*Express peer dependency below.

## Context

`createContextFactory` returns a function that creates your GraphQL context using a standard (extensible) representation, including:

- `logger`: a logger instance to use downstream of resolvers, built by your `requestLogger` factory, which receives both the resolved request metadata and the resolved `user` so you can enrich log output with user-derived fields (see [Request logger](#request-logger))
- `requestInfo`: useful request info — `source` (`http` or `subscription`), `protocol` (`http`/`https`/`ws`/`wss`), `host`, `baseUrl`, `url`, correlation/client headers, etc. Use it for per-request behaviour (multi-tenant apps), passing correlation headers downstream, etc. See [Request info](#request-info)
- `user`: an object representing the user or system identity (see [User](#user); defaults to a `User` built from JWT claims when `createUser` is omitted)
- anything else you wish to add to the context via `augmentContext`

### Step 1 - Define your context + creation

context.ts

```ts
// define the extra stuff added to our app's context
type ExtraContext = {
  services: Services
  loaders: Loaders
}

// configure the createContext function
// TUser is inferred from `createUser`, TAugment is inferred from `augmentContext`'s return type
export const createContext = createContextFactory({
  // keys of the user claims (JWT payload) to include in the request metadata passed to the requestLogger factory
  claimsToLog: ['oid', 'aud', 'tid', 'azp', 'iss', 'scp', 'roles'],
  // keys of the request info to include in the request metadata passed to the requestLogger factory
  requestInfoToLog: ['origin', 'requestId', 'correlationId'],
  // build the per-request logger; receives the request metadata and the resolved user
  // e.g. enrich log output with user-derived fields like multi-tenant `instance`
  requestLogger: (requestMetadata, user) => logger.child({ ...requestMetadata, instance: user?.instance }),
  // resolve the user for each request — optional; omit to use the default User-from-JWT behaviour
  // (required when you supply a narrower TUser generic)
  createUser: async ({ claims }) => new AppUser(claims),
  // build the rest of the app context — annotate the return type to lock in inference
  augmentContext: (context): ExtraContext => {
    const services = createServices(context)
    const loaders = createLoaders(services)
    return { services, loaders }
  },
})

// derive the full context type from the factory's return type
export type GraphQLContext = Awaited<ReturnType<typeof createContext>>
```

### Step 2 - Map the context creation to implementation

These examples show how you might map implementation-specific context functions to your implementation-agnostic context creation function (from step 1).
Note: examples assume that a JWT auth middleware has set `req.user` to the decoded token payload (claims). This is optional.

app.ts

```ts
// wire up the createContext function, providing `ContextInput` for apollo-server-express implementation)
const server = new ApolloServer({
  ...apolloServerConfig,
  context: ({ req }) => createContext({ req, claims: req.user }),
})
```

lambda.ts

```ts
// wire up the createContext function, providing `ContextInput` for apollo-server-lambda implementation
const server = new ApolloServer({
  ...apolloServerConfig,
  context: ({ event, context, express: { req } }) =>
    createContext({ req, claims: req.user, event: event as LambdaEvent, context: context as LambdaContext }),
})
```

yoga.ts

```ts
// wire up the createContext function, providing `ContextInput` for graphql-yoga implementation
const graphqlServer = createServer({
  ...yogaServerConfig,
  context: ({ req }) => createContext({ req, claims: req.user }),
})
```

## Request info

`context.requestInfo` is built for every request — both HTTP and websocket subscription connects — so downstream code can distinguish sources, rebuild URLs, pass through correlation headers, etc.

| Field           | Description                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `requestId`     | `x-request-id` header if present, otherwise a freshly generated UUID.                                                                                                          |
| `source`        | `'http'` for regular requests, `'subscription'` for websocket connects.                                                                                                        |
| `protocol`      | `'http'` / `'https'` for HTTP, `'ws'` / `'wss'` for subscriptions (resolved via `x-forwarded-proto` or TLS socket encryption).                                                 |
| `host`          | Hostname only (no port). Prefers `x-forwarded-host`, falls back to the `Host` header, then `req.hostname` (Express only).                                                      |
| `port`          | Port parsed from `x-forwarded-host` / `Host` header when present; `undefined` otherwise.                                                                                       |
| `baseUrl`       | Fully-qualified origin (`scheme://host[:port]`) with default ports stripped. For subscriptions the scheme is normalised to `http(s)` so the value composes with relative URLs. |
| `url`           | `req.originalUrl` for HTTP, `req.url` for subscription connects.                                                                                                               |
| `origin`        | `Origin` header.                                                                                                                                                               |
| `referer`       | `Referer` header.                                                                                                                                                              |
| `correlationId` | `x-correlation-id` header.                                                                                                                                                     |
| `arrLogId`      | `x-arr-log-id` header (Azure Front Door / ARR).                                                                                                                                |
| `clientIp`      | First value from `x-forwarded-for`, falling back to `socket.remoteAddress`.                                                                                                    |
| `userAgent`     | `User-Agent` header.                                                                                                                                                           |

You can add more via `augmentRequestInfo(input)`. Lambda deployments also get `functionName` and `awsRequestId` when a `LambdaContext` is supplied.

Helpers are exported for custom wiring: `buildBaseRequestInfo(req)` (Express), `buildConnectRequestInfo(req)` (websocket `IncomingMessage`), and `requestBaseUrl` / `connectRequestBaseUrl`.

## Request logger

The `requestLogger` config accepts either a pre-built `Logger` or a factory `(requestMetadata, user) => Logger`.

The factory form runs per request and receives:

- `requestMetadata` — an object containing `request` (the subset of `requestInfo` selected by `requestInfoToLog`) and `user` (the subset of claims selected by `claimsToLog`)
- `user` — the resolved `user` value returned by `createUser` (typed as your `TUser`)

This lets you enrich log output with fields derived from the resolved user, for example a multi-tenant instance id or an internal user id from your database, that aren't present on the raw JWT claims:

```ts
requestLogger: (requestMetadata, user) =>
  logger.child({
    ...requestMetadata,
    instance: user?.instance,
    userId: user?.id,
  }),
```

## User

By default, if `claims` (decoded token `JwtPayload`) are available, the `GraphQLContext.user` property will be set by constructing a `User` instance.

The User class adds some handy getters over raw claims (decodedJWT payload) and provides access to the JWT (access token) for on-behalf-of downstream authentication flows. Note this may represent a user or service principal (system) identity.

| Property | Description                                                                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------- |
| claims   | The decoded JWT payload, set via the RequestInput.user field.                                                               |
| token    | The access token. By default, the bearer token from the `Authorization` header (see [Token extraction](#token-extraction)). |
| email    | The user's email via coalesced claim values: email, emails, preferred_username, unique_name, upn.                           |
| name     | The user's name (via the name or given_name and family_name claims).                                                        |
| id       | The user's unique and immutable ID, useful for contextual differentiation e.g. session keys (the oid or sub claim).         |
| scopes   | The user's scopes, via the scp claim split into an array of scopes.                                                         |
| roles    | The user's roles (via the roles claim).                                                                                     |

### Custom user

If you wish to customise your `GraphQLContext.user` object, provide a `createUser` function to override the default `User` creation.

```ts
const createUser: CreateUser = async ({ claims }) => {
  const roles = await loadRoles(claims.email)
  return { name: claims.name, email: claims.email, roles }
}

const graphqlServer = createServer({
  ...config,
  context: ({ req }) => createContext({ req, claims: req.user, createUser }),
})
```

### Token extraction

The default `createUser` sets `User.token` to the bearer token from the `Authorization` header. If clients authenticate another way, for example with a JWT assertion header that a proxy adds to the request, supply `extractToken` to return the token:

```ts
const createContext = createContextFactory({
  requestLogger,
  extractToken: ({ req }) => req.headers['x-goog-iap-jwt-assertion'] as string | undefined,
})
```

`extractToken` is not called when you supply `createUser`. For subscriptions, see [GraphQL subscriptions](#graphql-subscriptions).

## Shield (authorization)

The `shield` module checks a rule before each field of your schema resolves. One set of rules holds the access policy of the API, apart from the resolvers, and TypeScript checks it against your generated `Resolvers` type.

The `shield` and `field-middleware` modules need `@graphql-tools/utils`, an optional peer dependency. GraphQL 17 needs version 13 or later:

```sh
npm i @graphql-tools/utils
```

### applyPermissions

Returns a copy of the schema that checks the rule of each field.

```ts
import type { Resolvers } from '../generated/types'
import { applyPermissions, hasAnyRoleRule, hasRoleRule } from '@makerx/graphql-core/shield'

const isCoordinator = hasRoleRule('coordinator')
const isSystemAdmin = hasRoleRule('system-admin')
const isAuthorisedUser = hasAnyRoleRule('coordinator', 'system-admin')

const schema = applyPermissions<Resolvers>(
  makeExecutableSchema({ ... }),
  {
    Query: {
      user: isCoordinator,
    },
    Mutation: {
      '*': isCoordinator,
      createUser: isSystemAdmin,
    },
  },
  { fallbackRule: isAuthorisedUser },
)
```

A field uses the first of these rules that exists:

1. The rule of the field.
2. The `'*'` rule of its type.
3. `fallbackRule`, which is required, so a field that nobody listed still has a rule.

| Option          | Description                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| `fallbackRule`  | The rule of each field that the rules do not list.                                                           |
| `fallbackError` | The error of a refused field. Defaults to `unauthorisedError()`.                                             |
| `debug`         | Returns the error that a rule throws, in place of `fallbackError`. A rule that throws always refuses access. |

- `applyPermissions` throws when the rules name a type or a field that the schema does not have, or when a listed type or field has no rule. It also throws when an object of rules inherits a rule from its prototype.
- Do not deep merge the rules of fields into the rule of a whole type, such as `{ Query: allow }` with `{ Query: { user: deny } }`. The merge writes `user` onto the `allow` rule, and `applyPermissions` throws. Use `{ Query: { '*': allow } }` as the base.
- A rule cannot check an introspection type, such as `__Type`. To refuse introspection, turn it off in the GraphQL server.
- A subscription field is checked when the client subscribes, before the source starts, and again for each event. At subscribe, `parent` is the root value of the operation. For an event, `parent` is the payload.
- An error that a resolver throws passes through unchanged.
- A rule serialises as `{ name, cache }`, so a snapshot test shows which rule each field has. It does not show a change to what a rule checks.

### Role and scope rules

These functions create rules that read `ctx.user.roles` and `ctx.user.scopes`. Each uses the `contextual` cache.

| Helper                                   | Description                                                         |
| ---------------------------------------- | ------------------------------------------------------------------- |
| `hasRoleRule(role, ruleName?)`           | Passes when `user.roles` includes `role`.                           |
| `hasAnyRoleRule(...roles)`               | Passes when `user.roles` includes at least one of `roles`.          |
| `hasAnyRoleRuleWithName(name, ...roles)` | The same, with a rule name that you choose. Use it for a long list. |
| `hasScopeRule(scope)`                    | Passes when `user.scopes` includes `scope`.                         |
| `hasAnyScopeRule(...scopes)`             | Passes when `user.scopes` includes at least one of `scopes`.        |

The module also exports `allow` and `deny`.

### createRule

Creates a rule from a function. The generics are `<TContext, TParent = unknown, TArgs = unknown>`.

```ts
const isOwner = createRule<GraphQLContext, { ownerId: string }>('isOwner')((parent, _, ctx) => parent.ownerId === ctx.user?.id)

const isAdmin = createRule<GraphQLContext>('isAdmin', { cache: 'contextual' })((_, __, ctx) => ctx.user?.roles.includes('admin') === true)
```

The function returns `true` to admit the caller. `false` refuses with `fallbackError`, and an `Error` or a string refuses with that error.

A rule with `cache: 'contextual'` runs once for each operation, whatever the field. In a subscription, it runs once at subscribe and once for each event. Use it for a rule that reads only the context. The default, `no_cache`, runs the rule for each field.

There is no `and`, `or` or `not`. To combine conditions, write one rule that checks them all:

```ts
const canPublish = createRule<GraphQLContext>('canPublish', { cache: 'contextual' })(
  (_, __, { user }) => user?.roles.includes('editor') === true && user.scopes.includes('publish'),
)
```

### Why v4 replaces graphql-shield

graphql-shield last had a release in November 2022, and graphql-middleware in July 2023. Neither declares support for GraphQL 17, which Apollo Server 6 needs. Both also need patches: graphql-shield calls a function that Node.js removed, and graphql-middleware does not check a rule at `subscribe`.

The module keeps the name `shield` and the same shape of rules, so most policies move without a rewrite.

### Move from v3

Remove graphql-shield and graphql-middleware, and any patch or override of them.

| v3                                                                   | v4                                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `applyMiddleware(schema, createShieldSchema(rules, options))`        | `applyPermissions(schema, rules, options)`                              |
| `fallbackRule` is optional, and an unlisted field is open without it | `fallbackRule` is required                                              |
| `allowExternalErrors`                                                | Removed. The error of a resolver always passes through                  |
| `fallbackError` as a function or a string                            | An `Error`                                                              |
| The rule of a subscription field can run for each event only         | It also runs at subscribe, where `parent` is the root value             |
| `createRule()(fn)`                                                   | `createRule(name)(fn)`                                                  |
| `cache: 'strict'` or a function                                      | Removed. Use `contextual` or `no_cache`                                 |
| `or` and `race`                                                      | `hasAnyRoleRule` or `hasAnyScopeRule`, or one rule from `createRule`    |
| `and`, `chain`, `not` and `combineRuleWithAll`                       | One rule from `createRule` that checks all the conditions               |
| `applyMiddleware` of graphql-middleware, for other middleware        | `applyFieldMiddleware`                                                  |
| graphql-armor, for the query limits                                  | `queryLimitsRule`. Its error messages do not start with `Syntax Error:` |
| CommonJS and ES module builds                                        | ES modules only, on Node.js 22.18 or later                              |

A CommonJS project can still load v4, because Node.js 22.18 can load an ES module with `require()`. In TypeScript, set `module` to `nodenext` or `node20`. On GraphQL 16, `commonjs` works too. With `node16`, TypeScript refuses the import.

#### Jest in a CommonJS project

Jest can load v4 on Node.js 24.9 or later, with the `--experimental-vm-modules` flag. The Jest config does not change. This is tested with Jest 30.4 and 30.5.

```sh
NODE_OPTIONS=--experimental-vm-modules npx jest
```

On an earlier version of Node.js, leave the flag out and let Jest transform the package to CommonJS:

```ts
transform: {
  '@makerx/graphql-core/.+\\.mjs$': ['ts-jest', { tsconfig: { allowJs: true, module: 'commonjs' }, diagnostics: false }],
  // the transforms of the project
},
transformIgnorePatterns: ['node_modules/(?!@makerx/graphql-core/)'],
```

`jest.spyOn` can fail on an export of the package, with `Cannot redefine property`. Use `jest.mock` with a factory instead.

### Authorization errors

The `unauthorised` module provides shared helpers for producing forbidden errors, which `applyPermissions` and resolvers use.

| Helper                                     | Description                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `unauthorisedError(message?)`              | Builds a `GraphQLError` with Apollo's `FORBIDDEN` extension code and HTTP 403 status.                   |
| `throwUnauthorised(message?)`              | Throws `unauthorisedError`; return type is `never` so TypeScript narrows control flow past the call.    |
| `permissionInvariant(condition, message?)` | Assertion helper: throws `unauthorisedError` when `condition` is false, otherwise narrows it to `true`. |

```ts
permissionInvariant(ctx.user?.id === record.ownerId, 'Only the owner can edit this record')
// past this line, TypeScript knows the condition held
```

## Field middleware

`applyFieldMiddleware` returns a copy of the schema that runs a function around fields, for work such as access checks or error masking.

```ts
import { applyFieldMiddleware } from '@makerx/graphql-core/field-middleware'

const schema = applyFieldMiddleware(baseSchema, {
  Mutation: (resolve, parent, args, context, info) => {
    if (context.tenant.suspended) throw new Error('The tenant is suspended')
    return resolve(parent, args, context, info)
  },
})
```

- Give a map of object types to wrap their fields, or one function to wrap every field.
- The middleware that you apply last runs first.
- For a subscription field, the middleware runs when the client subscribes and again for each event.

## Query limits

`queryLimitsRule` is a validation rule that refuses an operation with too many aliases or directives, or with too much depth.

```ts
import { queryLimitsRule } from '@makerx/graphql-core'

const server = new ApolloServer({
  schema,
  validationRules: [queryLimitsRule({ maxAliases: 15, maxDirectives: 50, maxDepth: 10 })],
})
```

| Option          | Description                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxAliases`    | The most aliases in an operation, with those of `__typename`.                                                                              |
| `maxDirectives` | The most directives in an operation.                                                                                                       |
| `maxDepth`      | The most levels in an operation. An inline fragment adds one level, and a fragment spread adds two. The fields of `__schema` do not count. |
| `exposeLimits`  | Puts the limit and the count in the error message. Defaults to `true`.                                                                     |
| `onReject`      | Runs for each limit that an operation exceeds, for example to log it.                                                                      |

The counts include the fragments that an operation spreads, each time it spreads them. They do not limit the size of a document. For that, limit the size of the request body. The `maxTokens` option of the GraphQL parser limits the number of tokens.

## Logging

### logGraphQLOperation

Logs a GraphQL operation in a consistent format with the option of including any additional data. Top level and result level log data with null or undefined values will be omitted for berevity.

Refer to the `GraphQLLogOperationInfo` type for the definition of input.

This function can be used across implementations, e.g. in a [GraphQL Envelop plugin](https://www.envelop.dev/docs/plugins) or [ApolloServer plugin](https://github.com/MakerXStudio/graphql-apollo-server/blob/main/src/plugins/graphql-operation-logging-plugin.ts).

## Deprecation usage

### collectDeprecatedElementUsage

Reports every `@deprecated` schema element an operation uses, so you can tell whether a deprecated element is safe to remove.

```ts
const { elements, truncated } = collectDeprecatedElementUsage({ schema, document, operation, operationName, variables })
// elements:  [{ kind: 'input-field', name: 'WidgetFilterInput.legacyId', path: '$input.legacyId' }]
// truncated: false
```

Five kinds are detected: `output-field`, `argument`, `directive-argument`, `input-field` and `enum-value`.

Output fields and arguments are named in the operation document, so an AST walk finds them. Input fields and enum values are data the caller _supplies_ rather than selects, and can arrive either as a document literal or inside a variable — where the name appears nowhere in the AST — so the supplied variable values are walked too, against their declared input types.

Consumers generally don't call this directly. It is wired into `useSubscriptionsServer` via `includeDeprecatedElements` (below), and into Apollo Server by the `includeDeprecatedElements` option of [`graphqlOperationLoggingPlugin`](https://github.com/MakerXStudio/graphql-apollo-server), which adds the result to the operation log entry as `deprecatedElements`.

Behaviour worth knowing:

- **Results are deduplicated** on kind and name, and sorted. One request produces at most one entry per distinct element, so a 40-element list carrying the same deprecated field yields one record, not 40.
- **Only the executed operation counts.** A document may hold several operations but only one runs, so the others — and any fragments only they reach — are excluded.
- **Presence is the signal, explicit `null` included.** A client still sending a field would break if it were removed.
- **It never throws on malformed variables.** The walk runs before graphql-js coerces variables, so a payload whose shape contradicts its declared type reaches it; such values yield no records rather than an error.
- **Work is bounded** by `maxVariableDepth` (default 25), `maxVariableNodes` (default 10,000) and `maxElements` (default 50). Whenever any of them stops collection early, `truncated` is `true`.
- **`truncated` guards against a false negative.** Absence from `elements` only means an element went unused when `truncated` is `false`; on a truncated result the walk stopped before it finished. This matters because reading "nothing uses this" off an incomplete result is exactly how a still-used element gets deleted. Deduplication and null values do not set it — nothing is lost in either case.

Two limitations to design around:

- **This is request-side telemetry.** It observes values a caller _sends_, never values the server returns. A deprecated enum value that only ever appears in responses reads as unused however often the server returns it.
- **`path` is a best-effort debugging aid, not an aggregation key.** Aggregate on `name`. A field selected inside a fragment definition has no enclosing field in its ancestry, so its path is relative to the fragment rather than the operation — which is the common case for clients that use generated fragments.

## GraphQL subscriptions

This library includes a `subscriptions` module to provide simple setup using the [GraphQL WS](https://the-guild.dev/graphql/ws) package.

1. Install subscriptions dependencies (optional peer dependencies of this package):
   ```
   npm i graphql-ws ws
   ```
1. Subscription context setup:

   `createSubscriptionContextFactory` returns a function that creates an equivalent GraphQL context using input supplied to the [graphql-ws Server context callback](https://the-guild.dev/graphql/ws/docs/interfaces/server.ServerOptions#onconnect).

   Example showing both normal context + subscription context creation:

   ```ts
   type ExtraContext = { services: Services; dataSource: DataSource; dataLoaders: DataLoaders }

   // the `context` arg is typed `GraphQLContext<Logger, RequestInfo, AppUser | undefined>` here —
   // TUser flows through from `createUser`, so just annotate the return type and let inference do the rest
   const augmentContext = (context: GraphQLContext<Logger, RequestInfo, AppUser | undefined>): ExtraContext => {
     const services = createServices(context)
     const dataLoaders = createDataLoaders()
     return { services, dataSource, dataLoaders }
   }

   // create a context using request based input — TUser / TAugment inferred from the config
   const createContext = createContextFactory({
     claimsToLog,
     requestInfoToLog,
     requestLogger: (requestMetadata, user) => logger.child({ ...requestMetadata, instance: user?.instance }),
     createUser: ({ claims, req }) => findUpdateOrCreateUser(claims, req.headers.authorization?.substring(7)),
     augmentContext,
   })

   // create a context using graphql-ws Server#context callback input
   const createSubscriptionContext = createSubscriptionContextFactory({
     claimsToLog,
     requestInfoToLog,
     requestLogger: (requestMetadata, user) => logger.child({ ...requestMetadata, instance: user?.instance }),
     createUser: ({ claims, connectionParams }) => findUpdateOrCreateUser(claims, extractTokenFromConnectionParams(connectionParams)),
     augmentContext,
   })

   // share one context type between query and subscription paths
   export type GraphQLContext = Awaited<ReturnType<typeof createContext>>
   ```

1. Create a subscriptions server, using the ws-server cleanup function in your server lifecycle.

   The `useSubscriptionsServer` function sets up:
   - Auth token validation as part of establishing (or rejecting) the connection (behaviour defined by `verifyToken`, `extractToken` and `requireAuth` args)
   - GraphQL context creation
   - Logging from the server `onConnect`, `onDisconnect`, `onOperation`, `onNext` and `onError` callbacks
   - Refusal of query and mutation operations (see below)

   By default the server runs only subscription operations. It refuses a query or mutation operation with a `BAD_REQUEST` error, and does not close the connection. Queries and mutations sent over the websocket do not go through the HTTP request pipeline, so they bypass its checks (Express middleware, Apollo Server plugins, rate limits and similar). Pass `allowQueriesAndMutations: true` to run them, but only when the websocket path applies the same checks. Before 3.6.0 the server ran all operation types.

   Pass `includeDeprecatedElements: true` to add [deprecation usage](#collectdeprecatedelementusage) to the operation log entry as `deprecatedElements`. It is collected once, when the subscription is established, rather than per emitted payload — the usage is a property of the operation, not of each event.

   The server writes an operation log entry when a subscription is established and for each result, with the printed query and the variables. To keep sensitive values out of it, pass the same functions that you pass to the `adjustQuery` and `adjustVariables` options of [`graphqlOperationLoggingPlugin`](https://github.com/MakerXStudio/graphql-apollo-server) for the HTTP log. Each also receives the operation's `ExecutionArgs`.

   Pass `adjustErrors` to change an operation's errors before they are logged and sent to the client, for example to shorten a message that quotes a value of the request. It receives the errors and the operation as the client sent it. It covers a query that does not parse or validate, the errors of each result (such as a variable that cannot be coerced), and an error that the subscription throws. When it throws, or returns no errors, the operation gets one error with the message `The operation failed`.

   A query that does not parse gets its syntax error as an operation error, and the connection stays open. Before 3.7.0, graphql-ws wrote the error with `console.error` and closed the connection, with the error message as the close reason outside production.

   By default a connection's token is verified when the connection is established, and again each time the client subscribes on it. A token that no longer verifies then closes the connection with `4403 Forbidden`, and the operation is not run. Subscriptions already running continue until that happens.

   To give connections a set lifetime instead, pass `connectionExpiry`. It receives the claims `verifyToken` returned and returns the time the connection ends, in milliseconds since the epoch (or `undefined` for the default behaviour). At that time the connection is closed with `4403`, which ends every subscription running on it, and a time already past refuses the connection. Until then the client may subscribe again without the token being verified again: a connection's token cannot change.

   ```ts
   // End each connection when its token expires
   connectionExpiry: (claims) => (claims.exp === undefined ? undefined : claims.exp * 1000)

   // A short-lived token (such as a proxy's assertion) that proves a longer session: connections last an hour from when the token was issued
   connectionExpiry: (claims) => (claims.iat === undefined ? undefined : (claims.iat + 3600) * 1000)
   ```

   With a lifetime longer than the token's, a revoked session is noticed only when the connection ends.

   graphql-ws clients retry `4403` by default, but a retry succeeds only with a fresh token: pass `connectionParams` to `createClient` as a function that returns a current token, or authenticate the upgrade request afresh (by a cookie and a proxy, for example). A client that sends the same expired token fails again until its `retryAttempts` run out, and its subscriptions then end with an error.

   `keepAlive` sets the milliseconds between the server's websocket pings (default 12 seconds, graphql-ws's default; `0` turns them off). A connection that has not answered a ping by the time the next one is due is terminated. The pings also stop proxies and load balancers from closing an idle connection, so keep the interval below their idle timeouts.

   Example for Apollo Server (`wsServerCleanup` called in the `drainServer` plugin callback):

   ```ts
    export const startApolloServer = async (app: Express, httpServer: http.Server) => {
      logger.info('Building schema')
      const schema = createSchema()

      logger.info('Initialising subscriptions websocket server')
      const wsServerCleanup = useSubscriptionsServer({
        schema,
        httpServer,
        logger,
        createSubscriptionContext,
        jwtClaimsToLog: config.get('logging.userClaimsToLog'),
        requireAuth: true,
        verifyToken: (host, token) => verifyForHost(host, token, config.get('auth.bearer')),
      })

      logger.info('Starting apollo server')
      const server = new ApolloServer<GraphQLContext>({
        schema,
        plugins: plugins(httpServer, wsServerCleanup),
        introspection: true,
        csrfPrevention: true,
      })
      await server.start()

   ```

1. For authorisation, clients can include a connection parameter named `authorization` or `Authorization` using the HTTP header format `Bearer <token>`. Note: [Apollo Sandbox](https://studio.apollographql.com/sandbox/explorer) will include an `Authorization` connection parameter when you specify an HTTP `Authorization` header via the UI.

   If the token arrives another way, supply an `extractToken` function to both `useSubscriptionsServer` (which passes the token to `verifyToken`) and `createSubscriptionContextFactory` (which sets it as `User.token`). It receives the `connectRequest` (the HTTP upgrade request) and the `connectionParams`, and returns the token or `undefined`. For example, to read a JWT assertion header that a proxy adds to the upgrade request (browsers cannot set custom headers on a websocket request):

   ```ts
   const extractToken: ExtractSubscriptionToken = ({ connectRequest }) =>
     connectRequest.headers['x-goog-iap-jwt-assertion'] as string | undefined

   const createSubscriptionContext = createSubscriptionContextFactory({ requestLogger, extractToken })

   useSubscriptionsServer({ schema, httpServer, logger, createSubscriptionContext, extractToken, requireAuth: true, verifyToken })
   ```

### wrapSubscriptionIterator

Wraps an `AsyncIterableIterator` (e.g. one returned by a pubsub `asyncIterableIterator(...)` call) with two optional behaviours:

- `initialPayload` — a single event, an array of events, or a **factory** (`() => event | event[] | undefined | Promise<…>`) yielded before the wrapped iterator's events. Useful when a client subscribes after a state change has already happened, so they don't miss the current state while waiting for the next event. A factory may return `undefined` (e.g. a `findOne` that yields nothing) to mean "no snapshot", in which case iteration proceeds straight to the wrapped stream.
- `eventIsFinal` — a predicate that ends iteration eagerly when it returns `true` for an event. The triggering event is still yielded, then `wrapped.return()` is called to release resources. It is checked against every event from the wrapped iterator **and** against the _final_ entry of `initialPayload` (earlier entries are always yielded); if that final entry is terminal, iteration ends after the payload drains — in the value form without ever pulling the wrapped iterator.

#### Prefer the factory form for "snapshot then stream"

pubsub iterators (e.g. `graphql-subscriptions` / `graphql-redis-subscriptions`) subscribe to their channel **lazily, on the first `next()`**. If you read your snapshot (the initial payload) _before_ the iterator is pulled, the channel isn't live yet — any event published between the snapshot read and the subscription going live is **lost** _and_ missing from the snapshot, so the client can be left showing stale state until a manual refetch.

Passing `initialPayload` as a **factory** closes that window: the helper eagerly pulls the wrapped iterator once (establishing the subscription) _before_ invoking the factory to read the snapshot. Events fired during the snapshot read are then buffered by the wrapped iterator and delivered immediately after the snapshot, instead of being dropped.

```ts
return wrapSubscriptionIterator({
  iterator: pubsub().asyncIterableIterator(`topic.${id}`),
  // factory runs AFTER the subscription is kicked, so an event fired during the read isn't lost
  initialPayload: () => repo.find({ where: { id } }),
})
```

> The plain value form (a single event or array) is unchanged and still subscribes lazily — fine when there is no read between subscribe and snapshot (e.g. a cached value already in hand, as below).
>
> Detection is via `typeof initialPayload === 'function'`. If your event type is itself callable, wrap a value-form payload in an array (`[value]`) to disambiguate it from a factory.

Typical use is in a subscription resolver that needs to bridge a "current state" (cache or other persisted state lookup) with a live event stream, and close the subscription once a terminal event arrives:

```ts
const eventIsFinal = (data: BackgroundJobTopicData) =>
  [BackgroundJobStatus.Completed, BackgroundJobStatus.Failed].includes(data.event.status)

export const subscribeToBackgroundJobEvents = async (
  args: SubscriptionBackgroundJobEventArgs,
): Promise<AsyncIterator<BackgroundJobTopicData> & AsyncIterable<BackgroundJobTopicData>> => {
  const initialPayload = await getJobFinishedEventFromCache(args.jobId)
  const iterator = pubsub().asyncIterableIterator<BackgroundJobTopicData>(`${BACKGROUND_JOB_TOPIC}.${args.jobId}`)
  return wrapSubscriptionIterator({
    iterator,
    initialPayload: initialPayload ? [initialPayload] : undefined,
    eventIsFinal,
  })
}
```

The returned value is both an `AsyncIterator` and `AsyncIterable`, so it can be consumed via `for await` or by manual `next()` calls. `return()` and `throw()` are forwarded to the wrapped iterator when present.

## Utils

- `isIntrospectionQuery`: indicates whether the query is an introspection query, based on the operation name or query content.
- `extractAnonymousOperationName`: derives a synthetic operation name from a query source that has no explicit name, by combining the operation type with the first top-level selection — handy for logging/observability when clients send anonymous operations. Returns `undefined` if no top-level field can be found.

  ```ts
  extractAnonymousOperationName('{ users { id } }') // 'query users'
  extractAnonymousOperationName('mutation { createUser { id } }') // 'mutation createUser'
  extractAnonymousOperationName('subscription { onUpdate { id } }') // 'subscription onUpdate'
  ```

## GraphQL test helpers

The `@makerx/graphql-core/testing` submodule provides helpers for running GraphQL operations directly against a schema, without spinning up an HTTP or websocket server.

Bypassing the transport layer supports complete control over JWT payloads and other operation context inputs required to set up complex test scenarios.

This complements the `@makerx/graphql-apollo-server/testing` module, which exports `buildExecuteOperation` for running queries and mutations directly against an `ApolloServer` instance. Subscriptions normally flow over websockets via [graphql-ws](https://the-guild.dev/graphql/ws), so they need their own helper that calls `graphql.subscribe` directly against the schema.

### buildSubscribeOperation

`buildSubscribeOperation` accepts a `GraphQLSchema` (or async schema factory) and a context creation function and returns a `subscribeOperation` function which:

- is strongly typed to the GraphQL context
- accepts `TypedDocumentNode` subscriptions to provide strong operation typing
- forwards any additional arguments to the supplied context creation function
- returns the subscription's `AsyncIterableIterator<ExecutionResult<TData>>` so tests can consume events via `for await` or manual `next()` calls
- throws if the subscription fails to produce an iterator (e.g. a validation error), surfacing the underlying errors

The shape of the context creation function — and the JWT/user factories used to drive it — depends on your GraphQL implementation, so the example below illustrates one common pattern using [Vitest test contexts](https://vitest.dev/guide/test-context), matching the [`buildExecuteOperation`](https://github.com/MakerXStudio/graphql-apollo-server#apollo-server-test-helpers) examples for queries and mutations.

#### Vitest GraphQL context example

Note: extend auth context (e.g. `buildJwt`, `buildUserJwt`) and other context as required — see the [graphql-apollo-server test helper docs](https://github.com/MakerXStudio/graphql-apollo-server#vitest-auth-context-example) for a complete auth fixture example.

`test/graphql.ts`

```ts
import { buildSubscribeOperation } from '@makerx/graphql-core/testing'
import { test as baseTest } from './auth'

const createContext = async (jwtPayload?: JwtPayload): Promise<GraphQLContext> => {
  const user = await findUpdateOrCreateUser(jwtPayload, randomUUID())
  const baseContext: BaseContext = { user, logger, requestInfo, started: Date.now() }
  const extraContext = await augmentContext(baseContext)
  return { ...baseContext, ...extraContext }
}

export const test = baseTest
  .extend('schema', { scope: 'worker' }, async ({}) => createSchema())
  .extend('backgroundJobs', { scope: 'worker' }, backgroundJobsFixture)
  .extend('executeOperation', { scope: 'worker' }, async ({ schema }, { onCleanup }) => {
    const server = new ApolloServer<GraphQLContext>({ schema })
    onCleanup(() => server.stop())
    return buildExecuteOperation(server, createContext)
  })
  .extend('subscribeOperation', { scope: 'worker' }, async ({ schema }) => {
    return buildSubscribeOperation(schema, createContext)
  })
```

#### job-status.subscription.test.ts

The test below uses the `graphql` template-literal tag from [GraphQL-Codegen](https://the-guild.dev/graphql/codegen/docs/getting-started) to produce strongly typed operations.

```ts
import { describe, expect } from 'vitest'
import { graphql } from './gql'
import { test } from '../../../test/graphql'

const jobStatusSubscription = graphql(`
  subscription JobStatus($jobId: ID!) {
    jobStatus(jobId: $jobId) {
      jobId
      status
    }
  }
`)

describe('jobStatus subscription operation', () => {
  test('anonymous subscribes fail', async ({ subscribeOperation }) => {
    await expect(subscribeOperation({ subscription: jobStatusSubscription, variables: { jobId: 'job-1' } })).rejects.toThrow(
      /Not authenticated/,
    )
  })

  test('authenticated subscribers receive events until terminal status', async ({ subscribeOperation, buildUserJwt }) => {
    const jwt = buildUserJwt()
    const jobId = randomUUID()

    const iterator = await subscribeOperation({ subscription: jobStatusSubscription, variables: { jobId } }, jwt)

    // app-specific: trigger the events your subscription resolves over
    // await addJob('demo', { demoPayload: 'subscription-test' }, { jobId })

    const events: JobStatusSubscription[] = []
    for await (const result of iterator) {
      if (result.data) events.push(result.data)
    }

    expect(events.at(-1)?.jobStatus.status).toBe('Completed')
  })
})
```

The first argument is a `TypedSubscribeRequest` (`subscription`, `variables`, `operationName`); any further arguments are forwarded verbatim to the context creation function — in the example above, the optional `JwtPayload` produced by `buildUserJwt()`.

When pairing this helper with [`wrapSubscriptionIterator`](#wrapsubscriptioniterator), `eventIsFinal` will close the subscription once a terminal event arrives, ending the `for await` loop above without manual cleanup.

## \*Express peer dependency

ApolloServer v3 standardises on the Express request representation.

GraphQL Yoga uses the NodeJS http request representation, plus adds the Express version when using an Express server.

This library therefore takes a peer dependency on Express as the standard (common) request representation.

The ApolloServer [v4 roadmap](https://github.com/apollographql/apollo-server/blob/main/ROADMAP.md#replace-9-core-maintained-bindings-with-a-stable-http-abstraction) will standardise on the NodeJS http request representation.

This library may swap to the NodeJS http representation in a future version.
