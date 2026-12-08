import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsup'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string
}

const external = ['openloops', /^openloops\//, 'nanosaas', /^nanosaas\//]
const define = {
  __BLACKBOX_VERSION__: JSON.stringify(pkg.version),
}

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: false,
    clean: false,
    target: 'node22',
    platform: 'node',
    external,
    define,
  },
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    dts: false,
    sourcemap: false,
    clean: false,
    target: 'node22',
    platform: 'node',
    banner: {
      js: '#!/usr/bin/env node',
    },
    external,
    define,
  },
])
