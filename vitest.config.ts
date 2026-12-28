import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    server: {
      deps: {
        // Vite resolves `graphql` to its ESM build, but Node can load another build for an externalised package.
        // Inlining these packages makes them use the same graphql instance, so schemas built in tests pass its realm check.
        inline: ['graphql-ws', /@graphql-tools\//],
      },
    },
  },
})
