// Loads each entry of the built package with `require()`, as a CommonJS project does.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')

// @makerx/node-common throws on load when NODE_ENV is not set.
process.env.NODE_ENV ??= 'test'

const { name, exports: entries } = require('../dist/package.json')
// A package can load itself by name, through its own `exports`.
const requireFromDist = createRequire(require.resolve('../dist/package.json'))
const load = (entry) => requireFromDist(name + entry.slice(1))

for (const entry of Object.keys(entries)) {
  assert.ok(Object.keys(load(entry)).length > 0, `${entry} has no exports`)
}

// graphql throws when a schema comes from a second copy of graphql, so this also checks that both sides share one.
const { buildSchema, graphqlSync } = require('graphql')
const { allow, applyPermissions, deny } = load('./shield')
const schema = applyPermissions(buildSchema('type Query { open: String shut: String }'), { Query: { open: allow } }, { fallbackRule: deny })
const { data, errors } = graphqlSync({ schema, source: '{ open shut }', rootValue: { open: 'open', shut: 'shut' }, contextValue: {} })
assert.deepEqual({ ...data }, { open: 'open', shut: null })
assert.equal(errors?.length, 1)

console.log(`require() loads ${Object.keys(entries).length} entries of ${name} on Node.js ${process.version}`)
