import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Canonical package version: the root package.json of the published
// @asobacloud/nehanda package. There is no nested manifest; v2/ ships
// inside this package (root "files" includes "v2/").
const ROOT_PKG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')

let cachedVersion = null

export const getPackageVersion = () => {
  if (cachedVersion === null) {
    try {
      cachedVersion = JSON.parse(fs.readFileSync(ROOT_PKG_PATH, 'utf8')).version || '0.0.0'
    } catch {
      cachedVersion = '0.0.0'
    }
  }
  return cachedVersion
}
