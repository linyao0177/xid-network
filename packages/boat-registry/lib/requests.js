// How the testnet's hub does a request that takes several transactions, over a
// public RPC that fails now and then: an error that passes is tried again,
// waiting longer each time, and no transaction that may have gone out is sent
// a second time.
//
// Why a failed send is not just repeated: ethers asks for the block number
// next to every send, so a transaction the RPC took still looks like a failure
// when that read fails, and a dropped connection says nothing either way. Each
// transaction's hash is on disk before the transaction leaves. Only one the
// RPC refused is sent again; any other is waited for by its hash.

import fs from 'fs'
import { AsyncLocalStorage } from 'async_hooks'
import { Transaction } from 'ethers'
import { isRateLimit } from './chain.js'
import { approveJob, jobIdOf, sendJob } from './work.js'

const NONCE = ['NONCE_EXPIRED', 'REPLACEMENT_UNDERPRICED']
const NETWORK = ['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH']

// the RPC's own error, where ethers keeps one
const rpcError = (err) => err?.error ?? err?.info?.error ?? null
// a server behind the RPC's load balancer that does not take this call now:
// another one, or the same one a minute later, does
const unsupported = (err) => /method.*(not supported|not available|does not exist)/i.test(rpcError(err)?.message || '')

// Is this an error that passes by itself: the RPC limiting its callers or out
// of reach, or a nonce another server of it counted differently?
export function isTransient (err) {
  if (!err || err.final || err.code === 'INSUFFICIENT_FUNDS') return false
  const rpc = rpcError(err)
  if (/revert/i.test(rpc?.message || '')) return false
  if (isRateLimit(err) || unsupported(err) || NONCE.includes(err.code) || NETWORK.includes(err.code)) return true
  return rpc?.code === -32603 || /timed? ?out|temporarily|unavailable|header not found/i.test(rpc?.message || '')
}

// Did the RPC say it did not take this transaction? (Any other error to a
// send, a dropped connection or an internal error, leaves that open.)
const refused = (err) => isRateLimit(err) || unsupported(err) || err?.code === 'INSUFFICIENT_FUNDS' || NONCE.includes(err?.code)

// Runs a request, and again after an error: up to waits.length times while the
// error is one that passes, once after any other (a server a block behind can
// refuse what the next one takes), never after one marked final. No try starts
// later than maxMs after the first. again(err, ms): called before each wait.
export async function withRetries (run, { waits = [3000, 6000, 12000, 24000, 48000], maxMs = 240000, again = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = {}) {
  const start = now()
  for (let i = 0; ; i++) {
    try {
      return await run()
    } catch (err) {
      const tries = err.final ? 0 : isTransient(err) ? waits.length : 1
      if (i >= tries || now() - start + waits[i] > maxMs) throw err
      again(err, waits[i])
      await sleep(waits[i])
    }
  }
}

const final = (message) => Object.assign(new Error(message), { final: true })

// What each request under way has done so far, on disk: when the hub stopped
// half way, or a step failed, what is already paid is not paid again.
//   doing: request id -> { kind, steps: { <name>: 'started' | { v } }, out }
export class RequestSteps {
  // provider: the one the wallet sends through; landMs: how long to wait for a
  // transaction to be mined, asking every pollMs
  constructor ({ file, provider, landMs = 120000, pollMs = 2000 }) {
    this.file = file
    this.provider = provider
    this.landMs = landMs
    this.pollMs = pollMs
    this.doing = {}
    try { this.doing = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
    this.sending = new AsyncLocalStorage()
    // the send alone, not the reads ethers makes next to it
    const perform = provider._perform.bind(provider)
    provider._perform = (req) => {
      const step = req.method === 'broadcastTransaction' ? this.sending.getStore() : null
      if (!step) return perform(req)
      step.leaving(Transaction.from(req.signedTransaction).hash)
      const sent = perform(req)
      step.refused = sent.then(() => null, (err) => refused(err) ? err : null)
      return sent
    }
  }

  keep () {
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.doing))
    fs.renameSync(this.file + '.tmp', this.file)
  }

  // One step done once, for work that keeps its own account of what it paid.
  // A step that was under way when the hub stopped may have paid, so it is not
  // done again.
  async once (entry, name, fn) {
    const step = entry.steps[name]
    if (step === 'started') throw final(`${name} was under way when the hub stopped, and is not sent twice: ask again`)
    if (step) return step.v
    entry.steps[name] = 'started'
    this.keep()
    try {
      const v = await fn()
      entry.steps[name] = { v }
      return v
    } catch (err) {
      delete entry.steps[name] // it threw: taken as not done, and tried again
      throw err
    } finally {
      this.keep()
    }
  }

  // One transaction, sent once (send: sends it, and only it) and waited for.
  // Returns its receipt, also when an earlier try sent it.
  async tx (entry, name, send) {
    const step = entry.steps[name]
    if (step === 'started') throw final(`${name} was under way when the hub stopped, and is not sent twice: ask again`)
    const hash = step ? step.v : await this._send(entry, name, send)
    const receipt = await this._mined(hash)
    if (!receipt) throw final(`transaction ${hash} (${name}) was sent and is not confirmed yet: it is not sent twice`)
    if (receipt.status !== 1) {
      delete entry.steps[name] // reverted: it did nothing, so it may go again
      this.keep()
      throw new Error(`transaction ${hash} (${name}) failed`)
    }
    return receipt
  }

  async _send (entry, name, send) {
    let hash = null
    const step = {
      refused: null,
      leaving: (h) => {
        hash = h
        entry.steps[name] = { v: h }
        this.keep()
      }
    }
    try {
      const { hash: sent } = await this.sending.run(step, send)
      if (sent !== hash) throw final(`${name}: sent ${sent}, and ${hash} was kept`)
      return hash
    } catch (err) {
      if (!hash || err.final) throw err // it never left
      // the send's own answer, which may come after the error of a read
      const no = await step.refused
      // a nonce already used may be this transaction's, taken on a first
      // delivery: then it is there to find
      if (!no || (NONCE.includes(no.code) && await this._known(hash))) return hash
      delete entry.steps[name]
      this.keep()
      throw no
    }
  }

  // true also when that cannot be read: then it is waited for, not sent again
  async _known (hash) {
    try { return (await this.provider.getTransaction(hash)) !== null } catch { return true }
  }

  // the receipt, or null when there is none after landMs; a read that fails is
  // made again (waitForTransaction's first read has no one to catch its error)
  async _mined (hash) {
    const end = Date.now() + this.landMs
    for (;;) {
      try {
        const receipt = await this.provider.getTransactionReceipt(hash)
        if (receipt) return receipt
      } catch {}
      if (Date.now() >= end) return null
      await new Promise((resolve) => setTimeout(resolve, this.pollMs))
    }
  }

  // postJob (lib/work.js), one transaction at a time; returns the job's id.
  // <name>: { v: id } once it is known
  async postJob (entry, name, registry, payer, job) {
    if (entry.steps[name]) return this.once(entry, name)
    // not approved again once the job may be out: that would be left over
    if (!entry.steps[name + '-post']) await this.tx(entry, name + '-approve', () => approveJob(registry, payer, job.budget))
    const id = jobIdOf(registry, await this.tx(entry, name + '-post', () => sendJob(registry, payer, job)))
    entry.steps[name] = { v: id }
    this.keep()
    return id
  }

  // has this request posted its job of this name, or sent it?
  posted (entry, name) {
    return Boolean(entry.steps[name] || entry.steps[name + '-post'])
  }
}
