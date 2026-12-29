import fs from 'node:fs'
import path from 'node:path'
import { withTransaction } from './store.mjs'

const DEFAULT_EFFECTIVE = {
  model_config: {
    provider: 'zhipu',
    model_id: 'glm_4_7_flash',
    base_url: null,
  },
  permissions: { defaultMode: 'default', allow: [], deny: [], ask: [] },
  hooks: [],
  apiKeyHelper: null,
  mcp_servers: {},
  // Issue #75 — System-1 engine. Default is now "kev-0.8b" (the fine-tuned
  // asoba/nehanda-decision-v2 0.8B judge served by `kev.serve`): System-1
  // routes through the KEV adapter (lib/kev.mjs) via the lib/laya.mjs
  // predict-override seam. "laya" remains a valid opt-in (machine-wide Laya
  // sidecar) but is no longer the default. Fails loudly on invalid values —
  // no silent fallback (contract §1, AC-01). Note: a down KEV server is
  // surfaced as a typed error on the first real call (queryLaya degraded
  // path), not as a silent heuristic fallback — see lib/system1.mjs init
  // and the issue79 / system1 behavioral tests.
  system1: {
    engine: 'kev-0.8b',
    kevUrl: 'http://127.0.0.1:8008/v1/systemone',
    timeoutMs: 3000,
    coldTimeoutMs: 90000,
  },
}

/**
 * Validate a system1 config block (contract §1). Fails loudly with a typed
 * Error — never coerces. `engine` must be "laya" or "kev-0.8b"; `kevUrl`
 * must be an absolute http(s) URL; `timeoutMs`/`coldTimeoutMs` positive
 * integers.
 * @param {object} block - Resolved system1 block
 * @returns {object} the block, when valid
 */
function validateSystem1(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    throw new Error(`system1 block must be an object, got ${JSON.stringify(block)}`)
  }
  if (block.engine !== 'laya' && block.engine !== 'kev-0.8b') {
    throw new Error(`system1.engine must be "laya" or "kev-0.8b", got ${JSON.stringify(block.engine)}`)
  }
  let url
  try {
    url = new URL(block.kevUrl)
  } catch {
    throw new Error(`system1.kevUrl must be a valid absolute http(s) URL, got ${JSON.stringify(block.kevUrl)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`system1.kevUrl must use http or https, got ${JSON.stringify(block.kevUrl)}`)
  }
  for (const key of ['timeoutMs', 'coldTimeoutMs']) {
    if (!Number.isInteger(block[key]) || block[key] <= 0) {
      throw new Error(`system1.${key} must be a positive integer, got ${JSON.stringify(block[key])}`)
    }
  }
  return block
}

/**
 * Resolve the effective system1 block for a settings object: absent/partial
 * blocks are filled with contract defaults; present-but-invalid values fail
 * loudly. Used by bootstrapSettings/updateEffectiveSettings before persist
 * and by /config display (issue #75, T5).
 * @param {object | null | undefined} settings - any settings object
 * @returns {object} validated system1 block
 */
export function effectiveSystem1(settings) {
  const raw = settings?.system1
  if (raw === undefined || raw === null) {
    return validateSystem1({ ...DEFAULT_EFFECTIVE.system1 })
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`system1 block must be an object, got ${JSON.stringify(raw)}`)
  }
  return validateSystem1({ ...DEFAULT_EFFECTIVE.system1, ...raw })
}

/**
 * Get file modification time or null if file doesn't exist.
 * @param {string} filePath - Path to the file
 * @returns {Date | null} File modification time or null
 */
function getFileModificationTime(filePath) {
  try {
    const stats = fs.statSync(filePath)
    return stats.mtime
  } catch {
    return null
  }
}

/** §4.4 — bootstrap once at process start. */
export function bootstrapSettings(db, projectRoot) {
  const candidates = [
    path.join(projectRoot, '.ona', 'settings.json'),
    path.join(projectRoot, '.claude', 'settings.local.json'),
    path.join(projectRoot, 'settings.json'),
  ]
  
  // Step 1: Load settings from files (if they exist)
  let fileSettings = null
  let newestFileTime = null
  
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue
    try {
      const content = fs.readFileSync(p, 'utf8')
      const parsed = JSON.parse(content)
      fileSettings = deepMerge(fileSettings || {}, parsed)
      
      // Track newest file modification time
      const modTime = getFileModificationTime(p)
      if (modTime && (!newestFileTime || modTime > newestFileTime)) {
        newestFileTime = modTime
      }
    } catch {
      // Skip invalid JSON files
      continue
    }
  }
  
  // Step 2: Load existing settings from database
  const row = db.prepare(`SELECT json, updated_at FROM settings_snapshot WHERE scope = 'effective'`).get()
  
  let dbSettings = null
  let dbTimestamp = null
  
  if (row) {
    try {
      dbSettings = JSON.parse(row.json)
      dbTimestamp = new Date(row.updated_at)
    } catch {
      // Database has invalid JSON, treat as empty
      dbSettings = null
    }
  }
  
  // Step 3: Determine merge strategy based on timestamps
  let shouldUpdateDatabase = false
  let finalSettings = null
  let source = null
  
  if (!dbSettings) {
    // Case A: Database is empty (first run)
    // Merge: File > Defaults
    finalSettings = deepMerge(structuredClone(DEFAULT_EFFECTIVE), fileSettings || {})
    shouldUpdateDatabase = true
    source = 'bootstrap-first-run'
  } else if (fileSettings && newestFileTime && newestFileTime > dbTimestamp) {
    // Case B: File was manually edited after last database update
    // Merge: File > Database > Defaults
    finalSettings = deepMerge(structuredClone(DEFAULT_EFFECTIVE), dbSettings)
    finalSettings = deepMerge(finalSettings, fileSettings)
    shouldUpdateDatabase = true
    source = 'bootstrap-file-newer'
  } else {
    // Case C: Database has settings and is newer than (or equal to) file
    // Keep database settings unchanged (preserves runtime changes)
    finalSettings = dbSettings
    shouldUpdateDatabase = false
    source = 'bootstrap-db-preserved'
  }
  
  // Issue #75 (T5): normalize + validate the system1 block in ALL merge
  // cases BEFORE any persist. Invalid values throw — no partial persist,
  // no silent fallback (AC-01 startup path). Legacy snapshots without a
  // system1 key get the default block filled.
  finalSettings.system1 = effectiveSystem1(finalSettings)

  // Step 4: Update database if needed
  if (shouldUpdateDatabase) {
    const json = JSON.stringify(finalSettings)
    withTransaction(db, () => {
      db.prepare(
        `INSERT OR REPLACE INTO settings_snapshot(scope, json, updated_at) VALUES ('effective', ?, datetime('now'))`,
      ).run(json)
    })
  }
  
  return finalSettings
}

export function getEffectiveSettings(db) {
  const row = db.prepare(`SELECT json FROM settings_snapshot WHERE scope = 'effective'`).get()
  if (!row) return structuredClone(DEFAULT_EFFECTIVE)
  try { return JSON.parse(row.json) } catch { return structuredClone(DEFAULT_EFFECTIVE) }
}

export function updateEffectiveSettings(db, patch) {
  const current = getEffectiveSettings(db)
  const merged = deepMerge(current, patch)
  // Issue #75 (T5): validate the effective system1 block BEFORE persist —
  // invalid values throw and nothing is written (AC-01 update path).
  merged.system1 = effectiveSystem1(merged)
  const json = JSON.stringify(merged)
  withTransaction(db, () => {
    db.prepare(
      `INSERT OR REPLACE INTO settings_snapshot(scope, json, updated_at) VALUES ('effective', ?, datetime('now'))`,
    ).run(json)
  })
  return merged
}

function deepMerge(a, b) {
  if (!b || typeof b !== 'object') return a
  const out = Array.isArray(a) ? [...a] : { ...a }
  for (const k of Object.keys(b)) {
    const bv = b[k]
    if (bv === undefined) continue
    if (bv && typeof bv === 'object' && !Array.isArray(bv) && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k] || {}, bv)
    } else {
      out[k] = bv
    }
  }
  return out
}
