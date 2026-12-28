// `tstk copy-package-json` writes the `import` condition for an ES module package, and Node.js does not match
// that condition for `require()`. The `default` condition matches both, so a CommonJS project can load the package.
import { readFileSync, writeFileSync } from 'node:fs'

const file = new URL('../dist/package.json', import.meta.url)
const packageJson = JSON.parse(readFileSync(file, 'utf8'))

for (const [entry, conditions] of Object.entries(packageJson.exports)) {
  if (!conditions.import) throw new Error(`The export ${entry} has no import condition`)
  packageJson.exports[entry] = { types: conditions.types, default: conditions.import }
}

writeFileSync(file, `${JSON.stringify(packageJson, null, 2)}\n`)
