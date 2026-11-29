// The testnet's health check (lib/health.js), no chain: node test/health.js

import { Interface } from 'ethers'
import { REGISTRY } from '../index.js'
import { assess, BATCH_SETTLED_TOPIC, countSettlements, gasRunway, missedBatches, SETTLE_SELECTORS, SITE_PROBES, siteProblems } from '../lib/health.js'

let passed = 0
let failed = 0
function check (name, ok, detail = '') {
  ok ? passed++ : failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`)
}

const now = 1795430000000
const hour = Math.floor(now / 3600000) * 3600 - 3600
const node = (name, gas, extra = {}) => ({ name, gas: String(gas), public: true, active: true, online: true, ...extra })
const snap = (over = {}) => ({
  at: now - 30000,
  totals: { devicesLive: 2, openJobs: 4, lastSettledAt: now / 1000 - 600 },
  nodes: [node('a', 0.3), node('b', 0.2)],
  hours: [{ hour, units: 24, txs: 4 }],
  ...over
})
const codes = (r) => r.alerts.map((a) => a.code)

const abi = new Interface(REGISTRY.abi)
check('the selectors are settleMany and settleBatchMany', SETTLE_SELECTORS[0] === abi.getFunction('settleMany').selector && SETTLE_SELECTORS[1] === abi.getFunction('settleBatchMany').selector)

check('a working network is healthy', assess(snap(), { now, sent: { hour, count: 4 } }).ok)
check('an old snapshot is an alert', codes(assess(snap({ at: now - 11 * 60000 }), { now })).includes('stale-snapshot'))
check('a node low on gas is an alert', codes(assess(snap({ nodes: [node('a', 0.3), node('b', 0.01)] }), { now })).includes('low-gas'))
check('a node that is not public does not count', assess(snap({ nodes: [node('a', 0.3), node('x', 0, { public: false })] }), { now }).ok)
check('an offline node is an alert', codes(assess(snap({ nodes: [node('a', 0.3), node('b', 0.3, { online: false })] }), { now })).includes('node-offline'))

const quiet = (ms, totals = {}) => snap({ totals: { devicesLive: 2, openJobs: 4, lastSettledAt: (now - ms) / 1000, ...totals } })
check('74 minutes without a settlement is not an alert', assess(quiet(74 * 60000), { now }).ok)
check('76 minutes without a settlement is', codes(assess(quiet(76 * 60000), { now })).includes('not-settling'))
check('silence with no live device is not an alert', assess(quiet(5 * 3600000, { devicesLive: 0 }), { now }).ok)
check('no settlement in the 48 hours shown, with devices live, is an alert', codes(assess(snap({ totals: { devicesLive: 2, openJobs: 4 }, hours: [{ hour, units: 0, txs: 0 }] }), { now })).includes('not-settling'))
const older = snap({ totals: { devicesLive: 2, openJobs: 4 }, hours: [{ hour: hour - 3600 * 3, units: 6, txs: 1 }, { hour, units: 0, txs: 0 }] })
check('a hub that does not report the time falls back on the hours', codes(assess(older, { now })).includes('not-settling'))

const lists = (over) => snap({ totals: { devicesLive: 1, openJobs: 1, lastSettledAt: (now - 5 * 3600000) / 1000 }, jobs: [{ id: 1 }, { id: 2, closesAt: 123 }], devices: [], ...over })
check('a live device with no open job is not work', assess(lists({ devices: [{ last: now, jobs: [2] }] }), { now }).ok)
check('a live device with an open job is', codes(assess(lists({ devices: [{ last: now, jobs: [1] }] }), { now })).includes('not-settling'))
check('an open job on an offline device is not', assess(lists({ devices: [{ last: now - 3600000, jobs: [1] }] }), { now }).ok)
check('an open DePIN job is work with no device live', codes(assess(lists({ depin: { job: 1 } }), { now })).includes('not-settling'))

check('a few transactions that lost a race are not an alert', assess(snap(), { now, sent: { hour, count: 8 } }).ok)
const burning = assess(snap(), { now, sent: { hour, count: 104 } })
check('100 of 104 transactions settling nothing is an alert', codes(burning).includes('empty-settlements') && burning.metrics.empty === 100)
check('an explorer that did not answer is no alert', assess(snap(), { now, sent: null }).ok)

const at = (s) => new Date(s * 1000).toISOString()
const items = [
  { timestamp: at(hour + 3700), raw_input: `${SETTLE_SELECTORS[0]}00` },
  { timestamp: at(hour + 100), raw_input: `${SETTLE_SELECTORS[1]}00` },
  { timestamp: at(hour + 50), method: SETTLE_SELECTORS[0] },
  { timestamp: at(hour + 40), raw_input: '0xdeadbeef00' },
  { timestamp: at(hour - 10), raw_input: `${SETTLE_SELECTORS[1]}00` }
]
const counted = countSettlements(items, hour, hour + 3600)
check('only settlements inside the hour count, and the list ends at an older one', counted.count === 2 && counted.done === true, JSON.stringify(counted))

check('the batch topic is BatchSettled', BATCH_SETTLED_TOPIC === abi.getEvent('BatchSettled').topicHash)
const BOOT = 1795431724n
const settledBatch = (job, index, block, boot = BOOT) => ({ job, batch: (boot << 32n) | BigInt(index), block })
const live = [settledBatch(70, 1, 100), settledBatch(70, 3, 200), settledBatch(70, 4, 300), settledBatch(71, 1, 100), settledBatch(71, 2, 150), settledBatch(71, 3, 200)]
const gap = missedBatches(live, 0, 1000)
check('a batch skipped between two settled ones is found', gap.length === 1 && gap[0].job === 70 && gap[0].batch === `${BOOT}:2`, JSON.stringify(gap))
check('...in any order of settling', missedBatches([...live].reverse(), 0, 1000).length === 1)
check('an old gap is not news', missedBatches(live, 201, 1000).length === 0)
check('a very new gap may be batches settling out of order', missedBatches(live, 0, 199).length === 0)
check('batches of two boots leave no gap between them', missedBatches([settledBatch(70, 5, 100), settledBatch(70, 0, 200, BOOT + 1n)], 0, 1000).length === 0)
check('several batches skipped are each named', missedBatches([settledBatch(70, 1, 100), settledBatch(70, 4, 200)], 0, 1000).length === 2)
check('a skipped batch is an alert', codes(assess(snap(), { now, missed: gap })).includes('missed-batch'))
check('a chain that did not answer is no alert', assess(snap(), { now, missed: null }).ok)

// gas runway. xid-us's balance every two hours to 2026-11-29 07:00 UTC (the
// real readings): it was sent 0.40 in the step before the last
const ops = [{ name: 'tw', operator: '0xAA' }, { name: 'eu', operator: '0xBB' }, { name: 'us', operator: '0xCC' }, { name: 'jp', operator: '0xDD' }]
const usAt = [-86331, -79098, -71863, -64924, -57688, -50453, -43219, -36039, -28801, -21567, -14330, -7096, 140]
const usGas = [0.2879, 0.2776, 0.2746, 0.2731, 0.2664, 0.2558, 0.2453, 0.2213, 0.2108, 0.1981, 0.1881, 0.581, 0.571]
const usReadings = usAt.map((at, i) => ({ at, gas: { '0xcc': usGas[i] } }))
const only = (name) => ops.filter((o) => o.name === name)
const us = gasRunway(only('us'), usReadings)[0]
check('a day with a top-up gives the rate spent around it', Math.abs(us.perHour - 0.005) < 0.0001 && Math.round(us.hours) === 22, JSON.stringify(us))
check('and the runway is the gas now, above the stop line, over that rate', us.gas === 0.571 && Math.abs(us.hoursLeft - (0.571 - 0.05) / us.perHour) < 1e-9 && Math.round(us.hoursLeft) === 104, String(us.hoursLeft))
const fewSends = gasRunway(only('us'), usReadings.slice(1, 5), { minHours: 5 })[0]
const manySends = gasRunway(only('us'), usReadings.slice(5, 9), { minHours: 5 })[0]
check('two stretches of six hours in that day differ widely, which is why it reads a day', manySends.perHour > 3 * fewSends.perHour, `${fewSends.perHour.toFixed(4)} and ${manySends.perHour.toFixed(4)}`)

// readings every two hours of a day: gas(i), i = 0 (a day ago) to 12 (now)
const day = (gas) => Array.from({ length: 13 }, (_, i) => ({ at: i * 7200, gas: gas(i) }))
const steady = day((i) => ({ '0xaa': 0.6888 - 0.01848 * i, '0xbb': 0.5 - 0.0088 * i, '0xcc': 0.2731, '0xdd': 0.5 + 0.02 * i }))
const rw = gasRunway(ops, steady)
const tw = rw.find((r) => r.name === 'tw')
check('a steady spender: 0.00924 USDC/h and 45 h left', Math.abs(tw.perHour - 0.00924) < 1e-6 && Math.abs(tw.hoursLeft - 45.1) < 0.1 && tw.hours === 24, JSON.stringify(tw))
check('a node that spent nothing has no end', rw.find((r) => r.name === 'us').hoursLeft === Infinity)
check('a node whose balance only rose has no rate to go by', rw.find((r) => r.name === 'jp').perHour === null && rw.find((r) => r.name === 'jp').hoursLeft === null)
check('a node in no reading has no rate either', gasRunway([{ name: 'x', operator: '0xEE' }], steady)[0].hoursLeft === null && gasRunway(ops, [])[0].hoursLeft === null)
check('operators are matched in any case', gasRunway([{ name: 'tw', operator: '0xaA' }], steady)[0].hoursLeft !== null)
check('under twelve hours of steps is too little, twelve is enough', gasRunway(only('tw'), steady.slice(-6))[0].hoursLeft === null && gasRunway(only('tw'), steady.slice(-7))[0].hoursLeft !== null)
const holed = steady.map((r, i) => (i === 5 ? { at: r.at, gas: {} } : r))
check('a missing reading leaves out the two steps around it, not the rate', Math.abs(gasRunway(only('tw'), holed)[0].perHour - 0.00924) < 1e-6 && gasRunway(only('tw'), holed)[0].hours === 20)
const uneven = steady.map((r, i) => (i === 12 ? { at: r.at + 7200, gas: { '0xaa': r.gas['0xaa'] - 0.01848 } } : r))
check('a step counts for as long as it lasted', Math.abs(gasRunway(only('tw'), uneven)[0].perHour - 0.00924) < 1e-6 && gasRunway(only('tw'), uneven)[0].hours === 26)
check('45 hours of gas is no alert', assess(snap(), { now, runway: rw }).ok)
const shortRw = gasRunway(ops, day((i) => ({ '0xaa': 0.3 - i / 60, '0xbb': 0.5 })))
const shortR = assess(snap(), { now, runway: shortRw })
check('under 24 hours of gas is an alert, naming the node', codes(shortR).includes('gas-runway') && /tw 6 h/.test(shortR.alerts[0].text), shortR.alerts.map((a) => a.text).join('; '))
check('the shortest runway is reported', shortR.metrics.shortestRunway.name === 'tw' && Math.round(shortR.metrics.shortestRunway.hoursLeft) === 6)
const gone = assess(snap({ nodes: [node('a', 0.3), node('b', 0.01)] }), { now, runway: [{ name: 'b', gas: 0.01, perHour: 0.01, hoursLeft: 0 }] })
check('a node already below the stop line is low-gas, not short of runway', codes(gone).includes('low-gas') && !codes(gone).includes('gas-runway'))
check('a chain that did not give balances is no alert', assess(snap(), { now, runway: null }).ok && assess(snap(), { now }).metrics.shortestRunway === null)

// the site's request calls
const answers = (over = {}) => SITE_PROBES.map((p) => ({ name: p.name, status: p.status, error: p.error || 'device: its 64-hex-digit key', ...over[p.name] }))
const working = assess(snap(), { now, site: answers() })
check('request calls answering as they should are healthy', working.ok && working.metrics.siteProbes === '4/4', working.metrics.siteProbes)
check('the four calls are the request lookup, faucet, sponsor and enroll', SITE_PROBES.map((p) => p.path).join(' ') === `/api/request/${'0'.repeat(32)} /api/faucet /api/sponsor /api/depin/enroll`)
check('the probes only read: one GET, and POSTs sent with nothing in them', SITE_PROBES.filter((p) => p.method === 'GET').length === 1 && SITE_PROBES.filter((p) => p.method === 'POST').every((p) => p.status === 400))
const noRid = assess(snap(), { now, site: answers({ request: { status: 500, error: 'server error' } }) })
check('a request lookup answering 500 (a migration left out) is an alert', codes(noRid).includes('site-requests') && /request answered HTTP 500 \(server error\)/.test(noRid.alerts[0].text), noRid.alerts[0]?.text)
check('a request lookup the Worker does not route is an alert', codes(assess(snap(), { now, site: answers({ request: { status: 404, error: 'no such call' } }) })).includes('site-requests'))
check('a sponsor call answering 503 is an alert', codes(assess(snap(), { now, site: answers({ sponsor: { status: 503, error: 'the testnet is not set up here' } }) })).includes('site-requests'))
check('a POST that took an empty body (202) is an alert', siteProblems(answers({ faucet: { status: 202, error: undefined } })).length === 1)
const silent = assess(snap(), { now, site: answers({ enroll: { status: null, error: 'timeout' } }) })
check('a call that did not answer is reported and is no alert', silent.ok && silent.metrics.siteProbes === '3/4', silent.metrics.siteProbes)
check('not asking the site is no alert', assess(snap(), { now }).ok && assess(snap(), { now }).metrics.siteProbes === null)

// the readings do not hide each other
const all = assess(snap(), { now, missed: gap, runway: shortRw, site: answers({ request: { status: 500, error: 'server error' } }) })
check('gas, site and batch problems at once are three alerts', codes(all).sort().join() === 'gas-runway,missed-batch,site-requests', codes(all).join())
check('and each still has its metric', all.metrics.shortestRunway.name === 'tw' && all.metrics.siteProbes === '3/4' && all.metrics.missedBatches === gap.length)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
