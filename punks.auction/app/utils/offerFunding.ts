import type { ContractWritePlan } from '@networked-art/punks-sdk'
import { punksAuctionAbi } from '@networked-art/punks-sdk'
import type { Action, Asset } from '@spicenet-io/spiceflow-ui'
import {
  decodeEventLog,
  encodeFunctionData,
  isAddressEqual,
  isHash,
  maxUint256,
  zeroAddress,
  type Address,
  type Hash,
  type PublicClient,
  type TransactionReceipt,
} from 'viem'

export type Offer = {
  bidder: Address
  amount: bigint
  plan: ContractWritePlan
}

export async function offerCost(client: PublicClient, offer: Offer) {
  const { bidder, amount, plan } = offer
  const { address, abi, functionName, args, value } = plan.request
  if (
    client.chain?.id !== 1 ||
    functionName !== 'placeOffer' ||
    amount <= 0n ||
    amount !== value ||
    amount !== args?.[0]
  )
    throw new Error('Check the offer amount and switch to Ethereum.')

  const [balance, gas, fees] = await Promise.all([
    client.getBalance({ address: bidder }),
    client.estimateGas({
      account: bidder,
      to: address,
      value,
      data: encodeFunctionData({ abi, functionName, args }),
      // Simulate the exact payable call even when the bidder needs ETH.
      stateOverride: [{ address: bidder, balance: maxUint256 }],
    }),
    client.estimateFeesPerGas(),
  ])
  if (!fees.maxFeePerGas || gas <= 0n)
    throw new Error('Could not estimate the offer fee.')
  const fee = gas * fees.maxFeePerGas
  const reserve = (fee * 125n + 99n) / 100n
  const shortfall = amount + reserve - balance
  return { balance, fee, reserve, shortfall: shortfall > 0n ? shortfall : 0n }
}

export type Funding = Offer & Awaited<ReturnType<typeof offerCost>>

export function fundingAction({ bidder, shortfall }: Funding): Action {
  return {
    key: `fund-offer:${bidder}:${shortfall}`,
    executor: 'embedded',
    beneficiary: bidder,
    input: { chainId: 1, address: zeroAddress, symbol: 'ETH', decimals: 18 },
    build(raw, { beneficiary, chainId }) {
      if (
        chainId !== 1 ||
        raw !== shortfall ||
        raw <= 0n ||
        !isAddressEqual(beneficiary, bidder)
      )
        throw new Error('Review the funding amount and wallet again.')
      return { calls: [{ to: bidder, data: '0x', value: raw }] }
    },
  }
}

export function canFund(asset: Asset, bidder: Address) {
  return (
    asset.chainId !== 1 &&
    asset.location === 'external' &&
    asset.owner &&
    isAddressEqual(asset.owner, bidder) &&
    !asset.balanceError &&
    !asset.balanceStatus &&
    asset.balance > 0n
  )
}

export async function verifyDelivery(
  client: PublicClient,
  funding: Funding,
  hash: string,
) {
  if (!isHash(hash)) throw new Error('Waiting for the Ethereum receipt.')
  const receipt = await client.getTransactionReceipt({ hash })
  if (receipt.status !== 'success' || receipt.transactionHash !== hash)
    throw new Error('The ETH transfer could not be confirmed.')
  const { balance, fee } = await offerCost(client, funding)
  if (balance < funding.balance + funding.shortfall)
    throw new Error('The expected ETH balance has not been confirmed.')
  if (balance < funding.amount + fee)
    throw new Error(
      'ETH arrived but the offer fee increased. Check your balance.',
    )
}

export function placedOfferId(
  receipt: TransactionReceipt,
  { plan, bidder, amount }: Offer,
) {
  if (receipt.status !== 'success') return null
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, plan.request.address)) continue
    try {
      const decoded = decodeEventLog({
        abi: punksAuctionAbi,
        data: log.data,
        topics: log.topics,
      })
      if (decoded.eventName !== 'OfferPlaced') continue
      const slots = plan.request.args?.[1]
      const { args } = decoded
      if (
        Array.isArray(slots) &&
        args.slotCount === slots.length &&
        isAddressEqual(args.offerer, bidder) &&
        args.amountWei === amount &&
        args.offerId > 0n
      )
        return args.offerId
    } catch {
      // Other auction events, including the individual slot details.
    }
  }
  return null
}

// The dialog retries both wallet requests and receipt lookups. Only a
// definite user rejection can safely open a new wallet prompt here.
export function offerRequest(
  send: () => Promise<Hash>,
  preflight?: () => Promise<void>,
) {
  let sent: Promise<Hash> | undefined
  async function request() {
    try {
      await preflight?.()
    } catch (cause) {
      sent = undefined
      throw cause
    }

    try {
      return await send()
    } catch (cause) {
      const seen = new Set<object>()
      let error = cause
      while (error && typeof error === 'object' && !seen.has(error)) {
        seen.add(error)
        if ('code' in error && error.code === 4001) {
          sent = undefined
          throw cause
        }
        error = 'cause' in error ? error.cause : null
      }
      throw new Error(
        'Offer status unknown. Check your wallet activity before trying again.',
      )
    }
  }
  return () => (sent ??= Promise.resolve().then(request))
}
