#!/usr/bin/env node
process.env.NEHANDA_V2 = '1'
await import('../../bin/nehanda-ui.mjs')
