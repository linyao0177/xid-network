// Is the public testnet healthy? Decided from what anyone can read: the site's
// snapshot (/api/network), how its request calls answer, and the settlement
// transactions the nodes sent. No
// dependencies, so a scheduled check runs it without installing anything.

// settleMany and settleBatchMany (test/health.js checks them against the ABI)
export const SETTLE_SELECTORS = ['0x8bd7989c', '0x00ffbcab']

// BatchSettled(uint256 indexed id, uint64 indexed batch, bytes32 root, uint32 units, uint256 signers, uint256 pay)
export const BATCH_SETTLED_TOPIC = '0x5534f988519eb030e27dda557d0f5991adf9544ac609b3c5e52ff4a50d5e4d97'

export const HEALTH_LIMITS = {
  maxSnapshotAgeMs: 10 * 60000, // the hub pushes one every 30 s
  minGas: 0.05, // USDC on a node: about 20 settlements
  maxQuietMs: 75 * 60000, // the DePIN epoch settles every hour
  maxEmptyShare: 0.05, // of an hour's settlement transactions
  minEmpty: 5, // fewer than this in an hour is two nodes racing for a batch
  minRunwayHours: 24, // a node's gas, at the rate it spends, lasts at least this
  minRateHours: 12 // of readings that a node's rate can be taken from
}

// when a unit last settled, in ms: from the snapshot, or for a hub that does
// not report it yet, the end of the last hour with a settlement
function lastSettled (snap) {
  const at = snap.totals?.lastSettledAt
  if (at) return at * 1000
  const hours = (snap.hours || []).filter((h) => h.units > 0)
  return hours.length ? (Math.max(...hours.map((h) => h.hour)) + 3600) * 1000 : null
}

// is anything due to settle? A DePIN network's open job, or a live device with
// an open job: anyone can publish under a new key, so a live device alone is
// not work. (A snapshot without the lists falls back on its totals)
function hasWork (snap, now) {
  if (!snap.devices || !snap.jobs) return (snap.totals?.devicesLive || 0) > 0 && (snap.totals?.openJobs || 0) > 0
  const open = new Set(snap.jobs.filter((j) => !j.closed && !j.spent && !j.closesAt).map((j) => j.id))
  if (snap.depin?.job !== undefined && open.has(snap.depin.job)) return true
  return snap.devices.some((d) => now - d.last < 600000 && (d.jobs || []).some((id) => open.has(id)))
}

// The batches a job skipped: a later batch of the same boot settled and this
// one did not, which hourly settlements elsewhere would hide. settled:
// [{ job, batch (bigint), block }]. Only a gap whose next batch settled in
// fromBlock..toBlock counts: an old gap is not news, and a very new one may
// only be two batches settling out of order.
export function missedBatches (settled, fromBlock, toBlock) {
  const runs = new Map()
  for (const s of settled) {
    const k = `${s.job}:${s.batch >> 32n}`
    if (!runs.has(k)) runs.set(k, [])
    runs.get(k).push({ index: s.batch & 0xffffffffn, block: s.block })
  }
  const missed = []
  for (const [k, list] of runs) {
    const [job, boot] = k.split(':')
    list.sort((a, b) => (a.index < b.index ? -1 : 1))
    for (let i = 1; i < list.length; i++) {
      if (list[i].block < fromBlock || list[i].block > toBlock) continue
      for (let n = list[i - 1].index + 1n; n < list[i].index; n++) missed.push({ job: Number(job), batch: `${boot}:${n}` })
    }
  }
  return missed
}

// How long each node's gas lasts, at the rate it spent it. readings, oldest
// first: [{ at (seconds), gas: { [operator, lower case]: USDC } }]. Which node
// sends a batch is drawn per batch, so a rate over a few hours is mostly luck
// (over 6 hours a testnet node's varied more than fivefold): read a day. A
// step between two readings in which the balance rose (the node was funded)
// is left out, time and all; what it spent in that step is not known. So is
// one with a reading missing. With under minHours of steps left there is no
// rate to go by (perHour null). hoursLeft counts down to minGas, where the
// node stops settling; a node that spent nothing has Infinity.
export function gasRunway (nodes, readings, { minGas = HEALTH_LIMITS.minGas, minHours = HEALTH_LIMITS.minRateHours } = {}) {
  return nodes.map((n) => {
    const key = (n.operator || '').toLowerCase()
    const gas = readings.length ? readings[readings.length - 1].gas[key] : undefined
    let spent = 0
    let seconds = 0
    for (let i = 1; i < readings.length; i++) {
      const then = readings[i - 1].gas[key]
      const now = readings[i].gas[key]
      if (then === undefined || now === undefined || now > then) continue
      spent += then - now
      seconds += readings[i].at - readings[i - 1].at
    }
    const hours = seconds / 3600
    if (gas === undefined || !(hours > 0) || hours < minHours) return { name: n.name, gas: gas ?? null, perHour: null, hoursLeft: null, hours }
    const perHour = spent / hours
    return { name: n.name, gas, perHour, hoursLeft: perHour > 0 ? Math.max(0, gas - minGas) / perHour : Infinity, hours }
  })
}

// sent: { hour, count }, the settlement transactions the nodes sent in that
// hour; missed: from missedBatches; runway: from gasRunway (each null when it
// could not be read); site: the answers to SITE_PROBES (null when not asked).
// Returns { ok, alerts, metrics }
export function assess (snap, { now = Date.now(), sent = null, missed = null, runway = null, site = null, limits = {} } = {}) {
  const l = { ...HEALTH_LIMITS, ...limits }
  const alerts = []
  const alert = (code, text) => alerts.push({ code, text })
  const minutes = (ms) => Math.round(ms / 60000)

  const snapshotAgeMs = now - snap.at
  if (snapshotAgeMs > l.maxSnapshotAgeMs) alert('stale-snapshot', `the hub's last snapshot is ${minutes(snapshotAgeMs)} min old`)

  const nodes = (snap.nodes || []).filter((n) => n.public && n.active)
  const low = nodes.filter((n) => Number(n.gas) < l.minGas)
  if (low.length) alert('low-gas', `below ${l.minGas} USDC of gas: ${low.map((n) => `${n.name} ${Number(n.gas).toFixed(4)}`).join(', ')}`)
  // (a node already below minGas is low-gas, not short of runway)
  const short = (runway || []).filter((r) => r.hoursLeft !== null && r.hoursLeft < l.minRunwayHours && r.gas >= l.minGas)
  if (short.length) alert('gas-runway', `gas lasts under ${l.minRunwayHours} h at the rate spent: ${short.map((r) => `${r.name} ${Math.round(r.hoursLeft)} h (${r.perHour.toFixed(4)} USDC/h)`).join(', ')}`)
  const offline = nodes.filter((n) => n.online === false)
  if (offline.length) alert('node-offline', `offline: ${offline.map((n) => n.name).join(', ')}`)

  // silence only counts while there is work to settle
  const last = lastSettled(snap)
  const quietMs = last === null ? null : Math.max(0, now - last)
  const working = hasWork(snap, now)
  if (working && (quietMs === null || quietMs > l.maxQuietMs)) {
    alert('not-settling', quietMs === null ? 'devices are live and nothing settled in the last 48 hours' : `devices are live and nothing settled for ${minutes(quietMs)} min`)
  }

  let empty = null
  let emptyShare = null
  if (sent) {
    const settled = (snap.hours || []).find((h) => h.hour === sent.hour)?.txs || 0
    empty = Math.max(0, sent.count - settled)
    emptyShare = sent.count ? empty / sent.count : 0
    if (empty >= l.minEmpty && emptyShare > l.maxEmptyShare) alert('empty-settlements', `${empty} of ${sent.count} settlement transactions in the last full hour settled nothing`)
  }

  const broken = site ? siteProblems(site) : []
  if (broken.length) alert('site-requests', `the site's request calls are broken: ${broken.join(', ')}`)

  if (missed && missed.length) alert('missed-batch', `not settled while a later batch was: ${missed.map((m) => `job ${m.job} batch ${m.batch}`).join(', ')}`)

  return {
    ok: alerts.length === 0,
    alerts,
    metrics: {
      snapshotAgeMin: minutes(snapshotAgeMs),
      lowestGas: nodes.length ? Math.min(...nodes.map((n) => Number(n.gas))) : null,
      quietMin: quietMs === null ? null : minutes(quietMs),
      sent: sent ? sent.count : null,
      empty,
      emptyShare,
      missedBatches: missed ? missed.length : null,
      shortestRunway: shortest(runway),
      siteProbes: site ? `${site.filter((a) => a.status != null).length - broken.length}/${site.length}` : null
    }
  }
}

// the node whose gas runs out first, of those with a rate: { name, hoursLeft }
function shortest (runway) {
  const known = (runway || []).filter((r) => r.hoursLeft !== null)
  if (!known.length) return null
  const r = known.reduce((a, b) => (b.hoursLeft < a.hoursLeft ? b : a))
  return { name: r.name, hoursLeft: r.hoursLeft }
}

// how many of these explorer transactions are settlements sent in [from, to)
// (seconds); done is true once the list reached a transaction before `from`
export function countSettlements (items, from, to) {
  let count = 0
  let done = false
  for (const t of items) {
    const at = Date.parse(t.timestamp) / 1000
    if (at < from) { done = true; continue }
    if (at >= to) continue
    const selector = (t.raw_input || '').slice(0, 10) || t.method
    if (SETTLE_SELECTORS.includes(selector)) count++
  }
  return { count, done }
}

// Calls to the site's faucet, sponsor and enroll that change nothing, and what
// each answers while those calls work. A request id nobody was given reads
// D1's requests table as a real one does: a table the Worker does not match
// (a migration left out) answers 500 here as the POSTs do. Each POST, sent
// with nothing in it, is turned away before it reaches D1: it shows the call
// is there and the Worker runs.
export const SITE_PROBES = [
  { name: 'request', method: 'GET', path: '/api/request/' + '0'.repeat(32), status: 404, error: 'no such request' },
  { name: 'faucet', method: 'POST', path: '/api/faucet', status: 400 },
  { name: 'sponsor', method: 'POST', path: '/api/sponsor', status: 400 },
  { name: 'enroll', method: 'POST', path: '/api/depin/enroll', status: 400 }
]

// answers: [{ name, status, error }] (status null: no answer, which is
// reported and is not a problem by itself). The problems, one line each
export function siteProblems (answers) {
  const problems = []
  for (const a of answers) {
    const probe = SITE_PROBES.find((p) => p.name === a.name)
    if (!probe || a.status === null || a.status === undefined) continue
    const wrong = a.status !== probe.status || (probe.error && a.error !== probe.error)
    if (wrong) problems.push(`${a.name} answered HTTP ${a.status}${a.error ? ` (${a.error})` : ''}, not ${probe.status}`)
  }
  return problems
}
