import type { TsToolkitConfig } from '@makerx/ts-toolkit'

const config: TsToolkitConfig = {
  packageConfig: {
    srcDir: 'src',
    outDir: 'dist',
    moduleType: 'module',
    exportTypes: 'module',
    main: 'index.ts',
    exports: {
      '.': 'index.ts',
      './field-middleware': 'field-middleware.ts',
      './shield': 'shield.ts',
      './subscriptions': 'subscriptions/index.ts',
      './testing': 'testing/index.ts',
    },
  },
}
export default config
