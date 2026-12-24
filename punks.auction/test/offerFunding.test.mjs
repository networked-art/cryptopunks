import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPunksSdk, punksAuctionAbi } from '@networked-art/punks-sdk'
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  zeroAddress,
} from 'viem'
import {
  canFund,
  fundingAction,
  offerCost,
  offerRequest,
  placedOfferId,
  verifyDelivery,
} from '../app/utils/offerFunding.ts'

const bidder = '0x0000000000000000000000000000000000000a11'
const auction = '0x0000000000000000000000000000000000000abc'
const hash = '0x' + '44'.repeat(32)
const amount = 10n ** 18n
const plan = createPunksSdk({ addresses: { auction } }).offers.preparePlace({
  amountWei: amount,
  slots: [{ includeIds: [17] }, { includeIds: [42] }],
})
const offer = { bidder, amount, plan }
const client = {
  chain: { id: 1 },
  getBalance: async ({ address }) => {
    assert.equal(address, bidder)
    return amount - 1n
  },
  estimateGas: async ({ account, to, data, value }) => {
    assert.equal(account, bidder)
    assert.equal(to, auction)
    assert.equal(value, amount)
    assert.equal(data, encodeFunctionData(plan.request))
    return 100001n
  },
  estimateFeesPerGas: async () => ({ maxFeePerGas: 3n }),
}
const funding = { ...offer, ...(await offerCost(client, offer)) }

test('uses the exact SDK slots, offer and gas reserve, rounded up in wei', async () => {
  assert.equal(funding.reserve, 375004n)
  assert.equal(funding.shortfall, 375005n)
  const full = { ...client, getBalance: async () => amount + funding.reserve }
  assert.equal((await offerCost(full, offer)).shortfall, 0n)
  await assert.rejects(offerCost({ ...client, chain: { id: 8453 } }, offer))
  await assert.rejects(offerCost(client, { ...offer, amount: amount + 1n }))
  await assert.rejects(
    offerCost({ ...client, estimateFeesPerGas: async () => ({}) }, offer),
  )
})

test('funds only native ETH to the bidder and never calls the auction', async () => {
  const action = fundingAction(funding)
  const context = { chainId: 1, beneficiary: bidder }
  assert.equal(action.executor, 'embedded')
  assert.equal(action.input.address, zeroAddress)
  assert.deepEqual((await action.build(funding.shortfall, context)).calls, [
    { to: bidder, value: funding.shortfall, data: '0x' },
  ])
  assert.throws(() => action.build(funding.shortfall - 1n, context))
  assert.throws(() =>
    action.build(funding.shortfall, { ...context, beneficiary: auction }),
  )
  assert.throws(() =>
    action.build(funding.shortfall, { ...context, chainId: 8453 }),
  )
})

test('only fresh, positive, cross-chain positions owned by the connected wallet qualify', () => {
  const asset = {
    chainId: 8453,
    location: 'external',
    owner: bidder,
    balance: 1n,
  }
  assert.ok(canFund(asset, bidder))
  for (const change of [
    { chainId: 1 },
    { balance: 0n },
    { owner: auction },
    { location: 'embedded' },
    { balanceError: 'failed' },
    { balanceStatus: 'stale' },
  ])
    assert.ok(!canFund({ ...asset, ...change }, bidder))
})

test('requires successful funding receipt, balance increase and current gas coverage', async () => {
  const delivered = {
    ...client,
    getBalance: async () => amount + funding.reserve,
    getTransactionReceipt: async () => ({
      transactionHash: hash,
      status: 'success',
    }),
  }
  await verifyDelivery(delivered, funding, hash)
  await assert.rejects(verifyDelivery(delivered, funding, 'missing'))
  for (const change of [
    { getBalance: async () => amount + funding.reserve - 1n },
    {
      getTransactionReceipt: async () => ({
        transactionHash: hash,
        status: 'reverted',
      }),
    },
    { estimateFeesPerGas: async () => ({ maxFeePerGas: 5n }) },
  ])
    await assert.rejects(
      verifyDelivery({ ...delivered, ...change }, funding, hash),
    )
})

test('only a successful auction event for this sender and value creates an offer ID', () => {
  const log = {
    address: auction,
    topics: encodeEventTopics({
      abi: punksAuctionAbi,
      eventName: 'OfferPlaced',
      args: { offerer: bidder, offerId: 91n },
    }),
    data: encodeAbiParameters(
      [{ type: 'uint96' }, { type: 'uint8' }],
      [amount, 2],
    ),
  }
  const receipt = { status: 'success', logs: [log] }
  assert.equal(placedOfferId(receipt, offer), 91n)
  assert.equal(placedOfferId(receipt, { ...offer, bidder: auction }), null)
  assert.equal(placedOfferId(receipt, { ...offer, amount: amount + 1n }), null)
  assert.equal(placedOfferId({ ...receipt, status: 'reverted' }, offer), null)
  assert.equal(placedOfferId({ ...receipt, logs: [] }, offer), null)
  assert.equal(
    placedOfferId({ ...receipt, logs: [{ ...log, address: bidder }] }, offer),
    null,
  )
})

test('accepting an existing offer never counts as placing a new one', () => {
  const accepted = {
    address: auction,
    topics: encodeEventTopics({
      abi: punksAuctionAbi,
      eventName: 'OfferAccepted',
      args: { offerId: 91n, punkId: 17n, seller: auction },
    }),
    data: encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }],
      [bidder, amount],
    ),
  }
  assert.equal(
    placedOfferId({ status: 'success', logs: [accepted] }, offer),
    null,
  )
})

test('double click and receipt retry reuse the same offer transaction', async () => {
  let count = 0
  const send = offerRequest(async () => {
    count++
    return hash
  })
  await Promise.all([send(), send()])
  assert.equal(await send(), hash)
  assert.equal(count, 1)
})

test('a rejected prompt is retryable but an uncertain submission cannot be repeated', async () => {
  let count = 0
  const send = offerRequest(async () => {
    if (++count === 1) throw { cause: { code: 4001 } }
    throw new Error('timeout')
  })
  await assert.rejects(send(), { cause: { code: 4001 } })
  await assert.rejects(send(), /status unknown/)
  await assert.rejects(send(), /status unknown/)
  assert.equal(count, 2)
})

test('preflight can recover without retrying balance checks after a confirmed send', async () => {
  let checks = 0
  const send = offerRequest(
    async () => hash,
    async () => {
      if (++checks === 1) throw new Error('Wrong chain')
    },
  )
  await assert.rejects(send(), /Wrong chain/)
  assert.equal(await send(), hash)
  assert.equal(await send(), hash)
  assert.equal(checks, 2)
})

test('a second click during preflight cannot reopen a rejected wallet prompt', async () => {
  let checks = 0
  let attempts = 0
  const send = offerRequest(
    async () => {
      attempts++
      throw { code: 4001 }
    },
    async () => {
      checks++
    },
  )
  const first = send()
  const second = send()
  assert.equal(first, second)
  await assert.rejects(first, { code: 4001 })
  assert.equal(checks, 1)
  assert.equal(attempts, 1)
  await assert.rejects(send(), { code: 4001 })
  assert.equal(attempts, 2)
})
