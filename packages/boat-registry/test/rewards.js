// How often a node withdraws its rewards (lib/boat-node.js checkRewards):
// node test/rewards.js
//
// Each withdrawal costs the node gas; on the testnet the hourly one was about
// a fifth of what a node spent. Matured rewards are safe on the registry (a
// slash takes only those not matured yet), so a node withdraws at most once
// in withdrawEveryMs.

import { BoatNode } from '../lib/boat-node.js'

let passed = 0
let failed = 0
function check (name, ok, detail = '') {
  ok ? passed++ : failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`)
}

// a node with only what checkRewards touches: a registry that matures
// `per` each check, and a tx() that runs the call
function fake ({ every, autoWithdraw = true, fail = false }) {
  const node = {
    autoWithdraw,
    withdrawEveryMs: every,
    lastWithdrawAt: 0,
    withdrawn: 0n,
    seller: null,
    operator: { address: '0x0000000000000000000000000000000000000001' },
    sent: 0,
    held: 0n,
    log () {},
    tx: async (f) => f(),
    registry: {
      rewards: async () => [0n, node.held],
      withdrawRewards: async () => {
        if (fail) throw new Error('reverted')
        node.sent++
        node.held = 0n
        return { wait: async () => ({ status: 1 }) }
      }
    }
  }
  node.check = async (per) => {
    node.held += per
    return BoatNode.prototype.checkRewards.call(node)
  }
  return node
}

const realNow = Date.now
let now = 1_000_000_000_000
Date.now = () => now
const HOUR = 3600_000

{
  const n = fake({ every: 24 * HOUR })
  await n.check(5n)
  check('the first matured rewards are withdrawn at once', n.sent === 1 && n.withdrawn === 5n, `sent ${n.sent}, withdrawn ${n.withdrawn}`)
  for (let h = 1; h < 24; h++) { now += HOUR; await n.check(5n) }
  check('no other withdrawal within the day', n.sent === 1 && n.held === 115n, `sent ${n.sent}, held ${n.held}`)
  now += HOUR
  await n.check(5n)
  check('a day later, all that matured meanwhile in one withdrawal', n.sent === 2 && n.withdrawn === 125n && n.held === 0n, `sent ${n.sent}, withdrawn ${n.withdrawn}`)
}

{
  const n = fake({ every: 24 * HOUR })
  await n.check(0n)
  now += 25 * HOUR
  await n.check(0n)
  check('nothing matured: nothing sent, however long', n.sent === 0)
}

{
  const n = fake({ every: 0 })
  for (let h = 0; h < 3; h++) { now += HOUR; await n.check(5n) }
  check('withdrawEveryMs 0: every check that finds rewards withdraws (the old way)', n.sent === 3 && n.withdrawn === 15n, `sent ${n.sent}`)
}

{
  const n = fake({ every: 24 * HOUR, autoWithdraw: false })
  await n.check(5n)
  check('autoWithdraw false: never', n.sent === 0)
}

{
  const n = fake({ every: 24 * HOUR, fail: true })
  let threw = false
  try { await n.check(5n) } catch { threw = true }
  check('a failed withdrawal is not counted, and is tried at the next check', threw && n.lastWithdrawAt === 0 && n.withdrawn === 0n)
}

Date.now = realNow
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
