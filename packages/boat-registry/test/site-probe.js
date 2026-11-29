// The health check's site probes (SITE_PROBES in lib/health.js) against the
// site's own Worker code (site/api.js) on a local SQLite standing in for D1:
// they must break when the real calls break, and only then.
// node test/site-probe.js (needs Node 22.5 or later, for node:sqlite)

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { SITE_PROBES, siteProblems } from '../lib/health.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const site = path.join(here, '../../../site')
if (!fs.existsSync(path.join(site, 'api.js'))) {
  console.log('SKIP no site/api.js here (an installed package, not the repository)')
  process.exit(0)
}
const { DatabaseSync } = await import('node:sqlite')
const { api } = await import(path.join(site, 'api.js'))
const { LIVE, missing, wanted } = await import(path.join(site, 'check-schema.mjs'))

let passed = 0
let failed = 0
function check (name, ok, detail = '') {
  ok ? passed++ : failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`)
}

// what the Worker calls on env.DB, over node:sqlite (which binds ?1, ?2 ... by
// name, where D1 takes them in order as it does plain ?)
function d1 (schema) {
  const db = new DatabaseSync(':memory:')
  db.exec(schema)
  return {
    db,
    prepare (sql) {
      let args = []
      const stmt = () => db.prepare(sql)
      return {
        bind (...a) {
          args = /\?\d/.test(sql) ? [Object.fromEntries(a.map((v, i) => [i + 1, v]))] : a
          return this
        },
        async first (col) {
          const row = stmt().get(...args)
          return row === undefined ? null : col ? row[col] : row
        },
        async run () { return { meta: { changes: stmt().run(...args).changes } } },
        async all () { return { results: stmt().all(...args) } }
      }
    }
  }
}

const schema = fs.readFileSync(path.join(site, 'schema.sql'), 'utf8')
// the database the 2026-11-26 deploy met: made before requests had rid
const beforeRid = schema.split('\n').filter((l) => !/^\s*rid TEXT,|requests_rid/.test(l)).join('\n')

const call = async (env, method, p, body) => {
  const headers = { Accept: 'application/json', 'CF-Connecting-IP': '192.0.2.1' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await api(new Request('https://iot.xid.network' + p, { method, headers, body }), env)
  return { status: res.status, body: await res.json().catch(() => ({})) }
}
const probe = async (env) => Promise.all(SITE_PROBES.map(async (p) => {
  const r = await call(env, p.method, p.path, p.method === 'POST' ? '{}' : undefined)
  return { name: p.name, status: r.status, error: r.body.error }
}))
const sponsor = (env) => call(env, 'POST', '/api/sponsor', JSON.stringify({ device: 'ab'.repeat(32) }))

check('the schema without rid differs from schema.sql', beforeRid !== schema && !/\brid\b/.test(beforeRid.replace(/--.*$/gm, '')))

const current = { DB: d1(schema), HUB_TOKEN: 'test' }
const fine = await probe(current)
check('on the current schema the probes find nothing wrong', siteProblems(fine).length === 0, JSON.stringify(fine.map((a) => a.status)))
const asked = await sponsor(current)
check('on the current schema a sponsor request is queued', asked.status === 202 && /^[0-9a-f]{32}$/.test(asked.body.id), String(asked.status))
const looked = await call(current, 'GET', '/api/request/' + asked.body.id)
check('and its id can be looked up', looked.status === 200 && looked.body.state === 'queued')

const old = { DB: d1(beforeRid), HUB_TOKEN: 'test' }
const broken = await probe(old)
const problems = siteProblems(broken)
check('on the schema without rid the request probe is a problem', problems.length === 1 && /^request answered HTTP 500/.test(problems[0]), problems.join('; '))
const failedAsk = await sponsor(old)
check('as a real sponsor request fails there', failedAsk.status === 500 && failedAsk.body.error === 'server error', String(failedAsk.status))

const unset = { DB: d1(schema) }
const noSecret = await sponsor(unset)
check('without the hub token a real request answers 503 (the empty-body probes cannot see that)', noSecret.status === 503)

// site/check-schema.mjs, run before a deploy: the same query on these databases
const want = wanted(schema)
check('schema.sql names the two tables, requests.rid and four indexes', Object.keys(want.tables).join() === 'kv,requests' && want.tables.requests.includes('rid') && want.tables.requests.length === 9 && want.indexes.length === 4, JSON.stringify(want))
const lackNow = missing(want, current.DB.db.prepare(LIVE).all())
check('the current schema lacks nothing', lackNow.length === 0, lackNow.join(', '))
const lackOld = missing(want, old.DB.db.prepare(LIVE).all())
check('the schema without rid lacks the column and its index', lackOld.join(', ') === 'column requests.rid, index requests_rid', lackOld.join(', '))
check('an empty database lacks both tables', missing(want, []).slice(0, 2).join(', ') === 'table kv, table requests')

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
