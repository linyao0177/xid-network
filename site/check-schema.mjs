// Does the remote D1 database have what schema.sql says the Worker uses? Run
// before a deploy (npm run deploy does): a Worker that writes a column the
// database lacks answers 500 to every faucet, sponsor and enroll request.
// Only reads the database. Exit code: 0 it has all of it, 1 something is
// missing (printed, with what to run), 2 the check could not run.
//
// usage: node check-schema.mjs [--database xid-testnet]

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const i = args.indexOf('--database')
const DATABASE = i >= 0 ? args[i + 1] : 'xid-testnet'

// tables with their columns, and indexes, from the CREATE statements
export function wanted (sql) {
  sql = sql.replace(/--.*$/gm, '')
  const tables = {}
  for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([^;]*)\);/g)) {
    tables[m[1]] = m[2].split(',').map((c) => c.trim().split(/\s+/)[0]).filter((c) => c && !/^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)$/i.test(c))
  }
  const indexes = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/g)].map((m) => m[1])
  return { tables, indexes }
}

// what schema says that the database (rows of { type, name, col }) lacks
export function missing (schema, rows) {
  const has = (type, name, col) => rows.some((r) => r.type === type && r.name === name && (col === undefined || r.col === col))
  const out = []
  for (const [table, cols] of Object.entries(schema.tables)) {
    if (!has('table', table)) { out.push(`table ${table}`); continue }
    for (const c of cols) if (!has('table', table, c)) out.push(`column ${table}.${c}`)
  }
  for (const idx of schema.indexes) if (!has('index', idx)) out.push(`index ${idx}`)
  return out
}

export const LIVE = `SELECT m.type AS type, m.name AS name, p.name AS col FROM sqlite_master m LEFT JOIN pragma_table_info(m.name) p ON m.type = 'table'
  WHERE m.type IN ('table', 'index') AND m.name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const schema = wanted(fs.readFileSync(path.join(here, 'schema.sql'), 'utf8'))
  let rows
  try {
    const out = execFileSync('npx', ['wrangler', 'd1', 'execute', DATABASE, '--remote', '--json', '--command', LIVE], { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    rows = JSON.parse(out)[0].results
  } catch (err) {
    console.log(`schema: not checked (${(err.stdout || err.message).trim().split('\n').slice(0, 3).join(' ')})`)
    process.exit(2)
  }
  const lack = missing(schema, rows)
  if (!lack.length) {
    console.log(`schema: ${DATABASE} has every table, column and index in schema.sql`)
    process.exit(0)
  }
  console.log(`schema: ${DATABASE} lacks ${lack.join(', ')}`)
  console.log('Apply the migration in schema.sql (its comments say what to run for a database made before a column existed), then deploy.')
  process.exit(1)
}
