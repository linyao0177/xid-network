// The hub's request steps (lib/requests.js): node test/requests.js
//
// An RPC that fails now and then stands in front of a real chain, with the
// hub's own provider and nonce manager. Whatever fails, and whenever, a
// request pays once: the checks count what is on the chain.

import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { HDNodeWallet, NonceManager, Transaction, Wallet, parseEther } from 'ethers'
import { attach, deploy, deployTestToken, providerFor, storeJob, verifyJob, isTransient, RequestSteps, withRetries } from '../index.js'
import { startChain, MNEMONIC } from './chain.js'

let passed = 0
let failed = 0
function check (name, ok, detail = '') {
  ok ? passed++ : failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`)
}

// ---- which errors pass, and how long they are waited out -------------------------

const unsupported = { code: 'UNKNOWN_ERROR', error: { code: -32601, message: 'method not supported' } }
check('"method not supported" passes (the testnet RPC, 2026-11-23 and 11-28)', isTransient(unsupported))
check('so do a rate limit, a timeout, a dropped connection and a used nonce', [{ error: { code: -32005 } }, { code: 'TIMEOUT' }, { code: 'ECONNRESET' }, { code: 'NONCE_EXPIRED' }].every(isTransient))
check('a limited estimate of the gas passes too', isTransient({ code: 'CALL_EXCEPTION', info: { error: { code: -32005, message: 'limit exceeded' } } }))
check('a revert, no funds, a bad request and a final error do not', [
  { code: 'CALL_EXCEPTION', info: { error: { code: -32603, message: 'execution reverted' } } },
  { code: 'INSUFFICIENT_FUNDS', info: { error: { code: -32603, message: 'insufficient funds' } } },
  new Error('device: its 64-hex-digit key'),
  Object.assign(new Error('x'), { code: 'TIMEOUT', final: true })
].every((e) => !isTransient(e)))

// runs withRetries on a clock of its own: the tries, and the waits between
async function tries (errors, opts = {}) {
  let clock = 0
  let n = 0
  const waits = []
  const out = await withRetries(async () => {
    clock += opts.takes || 0
    if (n < errors.length) throw errors[n++]
    n++
    return 'done'
  }, { now: () => clock, sleep: async (ms) => { waits.push(ms / 1000); clock += ms } }).catch((err) => err)
  return { n, waits: waits.join(' '), out }
}
const many = (err, n = 20) => Array(n).fill(err)
let t = await tries(many(unsupported, 5))
check('an error that passes is waited out for 93 s', t.out === 'done' && t.n === 6 && t.waits === '3 6 12 24 48', t.waits)
t = await tries(many(unsupported))
check('and then the request fails with it', t.out === unsupported && t.n === 6)
t = await tries(many(new Error('reverted')))
check('any other error is tried once more, as before', t.out instanceof Error && t.n === 2 && t.waits === '3')
t = await tries(many(Object.assign(new Error('sent'), { final: true })))
check('a final one is not tried again', t.out.message === 'sent' && t.n === 1)
t = await tries(many(unsupported), { takes: 100000 })
check('no try starts more than four minutes after the first', t.n === 3, `${t.n} tries`)

// ---- what is on the chain -------------------------------------------------------

const chain = await startChain(8571)
if (!chain) {
  console.log('SKIP anvil not installed: the rest')
  process.exit(failed ? 1 : 0)
}

// fault(call): undefined: passed on; { error }: answered so, and not passed on;
// { error, taken: true }: passed on, then answered so; 'drop': passed on, then
// the connection is cut. Transactions that got to the chain are kept in sent.
let fault = () => undefined
const sent = []
const proxy = http.createServer(async (req, res) => {
  let text = ''
  for await (const part of req) text += part
  const body = JSON.parse(text)
  let drop = false
  const answers = []
  for (const call of [].concat(body)) {
    const f = fault(call)
    let answer = { jsonrpc: '2.0', id: call.id, error: f?.error }
    if (!f || f.taken || f === 'drop') {
      if (call.method === 'eth_sendRawTransaction') sent.push(Transaction.from(call.params[0]).hash)
      const real = await (await fetch(chain.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(call) })).json()
      if (!f) answer = real
    }
    if (f === 'drop') drop = true
    answers.push(answer)
  }
  if (drop) return req.socket.destroy()
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(Array.isArray(body) ? answers : answers[0]))
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boat-requests-'))
// an error no promise handles would stop the hub
const unhandled = []
process.on('unhandledRejection', (err) => unhandled.push(err))

try {
  const admin = HDNodeWallet.fromPhrase(MNEMONIC).connect(chain.provider)
  const testToken = await deployTestToken(admin)
  const deployed = await deploy(admin, { token: await testToken.getAddress(), minStake: 100_000000n, unbonding: 600, epochLength: 3600, jobNotice: 10, jobFee: 0n })

  // the hub's wallet, as examples/testnet-hub.js makes it
  const provider = await providerFor(`http://127.0.0.1:${proxy.address().port}`, { pollingInterval: 100 })
  const key = new Wallet(Wallet.createRandom().privateKey, provider)
  await (await admin.sendTransaction({ to: key.address, value: parseEther('10') })).wait()
  const wallet = new NonceManager(key)
  wallet.address = key.address
  const registry = attach(await deployed.getAddress(), wallet)
  const token = testToken.connect(wallet)

  const PAY = 1_000000n
  const budget = PAY * 48n
  const job = (device) => ({ ...verifyJob({ window: 20 }), device, pay: PAY, quorum: 2, budget, batchUnits: 24 })
  const posted = async (device) => (await deployed.queryFilter('JobPosted')).filter((e) => e.args.device === '0x' + device).length
  const paidTo = (address) => chain.provider.getBalance(address)
  const file = path.join(tmp, 'requests')
  const steps = new RequestSteps({ file, provider, landMs: 3000, pollMs: 100 })
  let id = 0
  const entryOf = () => (steps.doing[++id] = { kind: 'test', steps: {} })
  let errors = []
  const retry = (run) => {
    errors = []
    return withRetries(run, { waits: [10, 10, 10, 10, 10], again: (err) => { errors.push(err); wallet.reset() } }).catch((err) => { wallet.reset(); return err })
  }
  // fails the calls of this method for which when(n) holds, n counting from 1
  const failing = (method, how, when = () => true) => {
    let n = 0
    fault = (call) => call.method === method && when(++n) ? how : undefined
  }
  const to = () => Wallet.createRandom().address
  const drip = (entry, address) => steps.tx(entry, 'gas', () => wallet.sendTransaction({ to: address, value: parseEther('0.1') }))
  const notTaken = { error: { code: -32601, message: 'method not supported' } }

  // as on 2026-11-28: everything went through up to the second job's post
  let device = 'a1'.repeat(32)
  let entry = entryOf()
  const both = async () => {
    await steps.tx(entry, 'fund', () => token.mint(wallet.address, budget * 2n))
    const verify = await steps.postJob(entry, 'verify', registry, wallet, job(device))
    const store = await steps.postJob(entry, 'store', registry, wallet, { ...job(device), ...storeJob({ window: 20 }) })
    return { verify, store }
  }
  let first = sent.length
  failing('eth_sendRawTransaction', notTaken, (n) => n >= 5 && n <= 8)
  let out = await retry(both)
  check('a sponsor request refused four times at its second job goes through', out.store === out.verify + 1 && errors.length === 4, `jobs ${out.verify} ${out.store}, ${errors.length} errors`)
  check('with five transactions: one mint, and an approval and a post for each job', sent.length - first === 5 && (await posted(device)) === 2, `${sent.length - first} sent, ${await posted(device)} jobs`)
  check('and the budgets paid once', (await testToken.balanceOf(wallet.address)) === 0n)
  first = sent.length
  const again = await both()
  check('asked for again, it answers the same and sends nothing', again.verify === out.verify && again.store === out.store && sent.length === first)

  // the RPC took the transaction, and the read ethers makes next to it failed
  device = 'a2'.repeat(32)
  entry = entryOf()
  await (await testToken.mint(wallet.address, budget * 10n)).wait()
  // (ethers asks for the block before it sends: failing from the estimate on)
  let reading = false
  let readsFailed = 0
  fault = (call) => {
    if (call.method === 'eth_estimateGas' && call.params[0].to.toLowerCase() === registry.target.toLowerCase()) reading = true
    if (!reading || call.method !== 'eth_blockNumber' || readsFailed >= 4) return undefined
    readsFailed++
    return notTaken
  }
  first = sent.length
  out = await retry(() => steps.postJob(entry, 'verify', registry, wallet, job(device)))
  check('a job whose post was taken while the read next to it failed is posted once', typeof out === 'number' && sent.length - first === 2 && (await posted(device)) === 1, `${sent.length - first} sent, ${await posted(device)} jobs, ${readsFailed} reads failed`)
  check('and that is not an error of the request', readsFailed > 0 && errors.length === 0)

  // no answer to the send, or an error that does not say it was refused
  for (const [name, how] of [
    ['a cut connection', 'drop'],
    ['an internal error', { error: { code: -32603, message: 'internal error' }, taken: true }],
    ['"already known"', { error: { code: -32000, message: 'already known' }, taken: true }],
    ['"nonce too low" (a first delivery was taken)', { error: { code: -32000, message: 'nonce too low' }, taken: true }]
  ]) {
    const address = to()
    entry = entryOf()
    first = sent.length
    failing('eth_sendRawTransaction', how, (n) => n === 1)
    out = await retry(() => drip(entry, address))
    check(`${name} after the transaction was taken: it is paid once`, out.status === 1 && sent.length - first === 1 && (await paidTo(address)) === parseEther('0.1'), out.message || `${sent.length - first} sent`)
  }

  // no answer, and the transaction never got there
  let address = to()
  entry = entryOf()
  first = sent.length
  failing('eth_sendRawTransaction', { error: { code: -32603, message: 'internal error' } })
  out = await retry(() => drip(entry, address))
  check('one that may be out and is not seen fails, and is not sent again', out.final === true && /not sent twice/.test(out.message) && errors.length === 0 && sent.length === first, out.message)
  fault = () => undefined
  out = await retry(() => drip(entry, address))
  check('nor when the request comes again', out.final === true && sent.length === first && (await paidTo(address)) === 0n)

  for (const [name, error] of [['a rate limit', { code: -32005, message: 'limit exceeded' }], ['a nonce another server counted', { code: -32000, message: 'nonce too low' }]]) {
    address = to()
    entry = entryOf()
    failing('eth_sendRawTransaction', { error }, (n) => n <= 3)
    out = await retry(() => drip(entry, address))
    check(`${name} at the send is tried again, and paid once`, out.status === 1 && errors.length === 3 && (await paidTo(address)) === parseEther('0.1'), out.message || `${errors.length} errors`)
  }

  // reading the receipt fails for a while (the provider's own four tries,
  // which take 3 s, and then one more)
  steps.landMs = 10000
  address = to()
  entry = entryOf()
  first = sent.length
  failing('eth_getTransactionReceipt', notTaken, (n) => n <= 4)
  out = await retry(() => drip(entry, address))
  check('a receipt that cannot be read at first is read again, and nothing is sent again', out.status === 1 && sent.length - first === 1 && errors.length === 0, out.message || `${sent.length - first} sent`)
  steps.landMs = 3000

  // the hub stopped after the send: its file has the hash
  fault = () => undefined
  address = to()
  entry = entryOf()
  let onDisk = null
  fault = (call) => {
    if (call.method === 'eth_sendRawTransaction') onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))[id]?.steps.gas?.v === Transaction.from(call.params[0]).hash
    return undefined
  }
  await drip(entry, address)
  check('the hash is on disk before the transaction leaves', onDisk === true)
  fault = () => undefined
  const later = new RequestSteps({ file, provider: await providerFor(chain.url), landMs: 3000, pollMs: 100 })
  first = await chain.provider.getTransactionCount(wallet.address)
  const r = await later.tx(later.doing[id], 'gas', () => { throw new Error('sent again') })
  check('a hub that starts again waits for it, and sends nothing', r.status === 1 && (await chain.provider.getTransactionCount(wallet.address)) === first)

  // what the hub before this one wrote: a job's id under its kind, and 'started'
  const old = { kind: 'sponsor', steps: { fund: { v: r.hash }, verify: { v: 7 }, store: 'started' } }
  check("an earlier hub's job id is used as it is", steps.posted(old, 'verify') && await steps.postJob(old, 'verify', registry, wallet, {}) === 7)
  out = await retry(() => steps.postJob(old, 'store', registry, wallet, {}))
  check('and a step it left under way is not sent again', out.final === true && errors.length === 0)
  check('no error was left without a handler', unhandled.length === 0, unhandled.map((e) => e.message).join('; '))
} catch (err) {
  check('the test ran to its end', false, err.stack)
} finally {
  proxy.closeAllConnections()
  proxy.close()
  chain.anvil.kill()
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
