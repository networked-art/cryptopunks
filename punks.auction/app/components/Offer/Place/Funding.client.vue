<template>
  <section class="funding">
    <h2>Fund with Spice Flow</h2>
    <p>Receive ETH on Ethereum, then confirm your offer separately.</p>
    <dl>
      <dt>Offer</dt>
      <dd>{{ formatEther(funding.amount) }} ETH</dd>
      <dt>Gas reserve</dt>
      <dd>{{ formatEther(funding.reserve) }} ETH</dd>
      <dt>Wallet balance</dt>
      <dd>{{ formatEther(funding.balance) }} ETH</dd>
      <dt>Receive</dt>
      <dd>{{ formatEther(funding.shortfall) }} ETH</dd>
    </dl>
    <p class="muted">To {{ funding.bidder }}</p>
    <small class="muted"
      >Includes a 25% buffer on estimated offer gas. Unused ETH stays in your
      wallet.</small
    >

    <div ref="mount" />
    <template v-if="view">
      <label>
        Pay from
        <select
          :value="view.selected"
          :disabled="view.busy"
          @change="view.choose(($event.target as HTMLSelectElement).value)"
        >
          <option value="">{{ view.placeholder }}</option>
          <option
            v-for="choice in view.choices"
            :key="choice.id"
            :value="choice.id"
          >
            {{ choice.label }}
          </option>
        </select>
      </label>
      <template v-if="view.review">
        <dl>
          <dt>Maximum spend</dt>
          <dd>{{ view.review.cap }}</dd>
          <dt>Spicenet fee</dt>
          <dd>{{ view.review.platform }}</dd>
          <dt>Network fees</dt>
          <dd>{{ view.review.network }}</dd>
        </dl>
        <small class="muted">
          {{ view.review.token }} · Fees included. Your wallet may charge
          additional gas on the source network.
        </small>
      </template>
      <p v-if="!view.authenticated">
        Sign in with this wallet to use a shared Spicenet account and review the
        final quote before payment.
      </p>
      <p role="status">{{ view.message }}</p>
    </template>
    <p
      v-else
      role="status"
    >
      Loading funding options…
    </p>
    <footer>
      <Button
        class="secondary"
        :disabled="view?.executing || submitting"
        @click="emit('back')"
      >
        Back
      </Button>
      <Button
        v-if="view"
        class="primary"
        :disabled="!view.allowed || submitting"
        @click="submit"
      >
        {{ view.label }}
      </Button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { usePrivy } from '@privy-io/react-auth'
import {
  assetPositionId,
  getChainName,
  SpiceFlowProvider,
  useAction,
  useSpiceAccount,
  type Asset,
} from '@spicenet-io/spiceflow-ui'
import { getConnection } from '@wagmi/core'
import { useConfig } from '@wagmi/vue'
import { createElement, useLayoutEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { formatEther, formatUnits, type PublicClient } from 'viem'
import { WagmiContext } from 'wagmi'
import {
  canFund,
  fundingAction,
  offerCost,
  verifyDelivery,
  type Funding,
} from '~/utils/offerFunding'

const props = defineProps<{ funding: Funding; client: PublicClient }>()
const emit = defineEmits<{ back: []; funded: [] }>()
const config = useConfig()
const mount = ref<HTMLElement>()
const submitting = ref(false)
const view = shallowRef<ReturnType<typeof useReview>>()
const { funding, client } = props
const { bidder, shortfall } = funding
const same = (a?: string, b?: string) =>
  !!a && a.toLowerCase() === b?.toLowerCase()
const units = (amount: bigint, token: { decimals: number; symbol: string }) =>
  `${formatUnits(amount, token.decimals)} ${token.symbol}`

// Keep the site's existing wagmi connector. React only hosts the SDK hooks.
function useReview() {
  const { ready, authenticated, user, login, logout } = usePrivy()
  const { embeddedAddress, externalAddress } = useSpiceAccount()
  const [source, setSource] = useState<Asset | null>(null)
  const [error, setError] = useState('')
  const linked =
    authenticated &&
    same(externalAddress, bidder) &&
    !!embeddedAddress &&
    !same(embeddedAddress, bidder) &&
    user?.linkedAccounts.some(
      (a) =>
        a.type === 'wallet' &&
        a.connectorType !== 'embedded' &&
        same(a.address, bidder),
    ) &&
    user.linkedAccounts.some(
      (a) =>
        a.type === 'wallet' &&
        a.connectorType === 'embedded' &&
        same(a.address, embeddedAddress),
    )

  const flow = useAction({
    source,
    amount: formatEther(shortfall),
    amountDirection: 'output',
    sourceWallet: 'external',
    balances: { external: true, embedded: false },
    recipient: bidder,
    actions: [fundingAction(funding)],
    gasTopUp: 'off',
    quoteOnlyAccount: linked ? undefined : bidder,
    async beforeSubmit(review) {
      if (
        !linked ||
        !quoteValid ||
        !review.feeQuote ||
        review.feeQuote.preview !== preview ||
        !same(flow.assets.externalAddress, bidder) ||
        review.operationKey !== flow.operationKey ||
        review.feeQuote.sourceSpendCap !== cap ||
        review.feeQuote.destinationAmount !== shortfall ||
        !same(flow.assets.embeddedWalletAddress, embeddedAddress) ||
        !review.selectedAsset ||
        assetPositionId(review.selectedAsset.asset) !== selected
      )
        throw new Error('Review the updated quote.')
      const { balance, fee } = await offerCost(client, funding)
      const { connector } = getConnection(config)
      if (
        !connector ||
        !same((await connector.getAccounts())[0], bidder) ||
        (await connector.getChainId()) !== 1 ||
        balance !== funding.balance ||
        fee > funding.reserve
      )
        throw new Error(
          'Wallet, balance or gas changed. Go back and review funding again.',
        )
    },
    async onSuccess(hash) {
      await verifyDelivery(client, funding, hash)
      emit('funded')
    },
  })
  const { status, assets, fees, quote } = flow
  const { sourceSpendCap: cap, preview } = fees
  const options = assets.selectable.filter((asset) => canFund(asset, bidder))
  const chosen =
    source &&
    options.find((a) => assetPositionId(a) === assetPositionId(source))
  const selected = chosen ? assetPositionId(chosen) : ''
  const executing = status.isExecuting || status.finalizing
  const pending =
    status.pending ||
    status.submissionStatus === 'unknown' ||
    status.sourceFundingStopped
  const busy = executing || pending || !!status.finalizationError
  const insufficient =
    flow.amount.isInsufficientBalance ||
    (chosen && cap !== undefined && cap > chosen.balance)
  const review =
    chosen &&
    cap &&
    cap > 0n &&
    preview &&
    fees.ready &&
    fees.destinationAmount === shortfall &&
    !fees.error &&
    !quote.quoteError &&
    !assets.error
      ? {
          cap: units(cap, chosen),
          token: chosen.isNative ? chosen.symbol : chosen.address,
          platform: units(preview.spicenetFee, preview),
          network: units(preview.gasFee + (preview.bridgeFee ?? 0n), preview),
        }
      : null
  // The SDK marks itself busy before invoking beforeSubmit. Recheck the
  // reviewed terms there, independently of the button's disabled state.
  const quoteValid = !!review && !insufficient
  const payable =
    quoteValid &&
    !busy &&
    !status.recoveryChecking &&
    !status.recoveryError &&
    flow.canExecute
  const check = linked && (!!status.recoveryError || pending)
  const mismatch = authenticated && !linked
  return {
    authenticated,
    busy,
    executing,
    review,
    selected,
    choices: options.map((a) => ({
      id: assetPositionId(a),
      label: `${units(a.balance, a)} · ${getChainName(a.chainId)}`,
    })),
    placeholder: assets.loading
      ? 'Checking balances…'
      : options.length
        ? 'Select token and network'
        : 'No available balances on other chains',
    choose(id: string) {
      setError('')
      setSource(options.find((a) => assetPositionId(a) === id) ?? null)
    },
    message:
      error ||
      status.finalizationError ||
      status.recoveryError ||
      (busy && status.statusMsg) ||
      (mismatch && 'Sign in with the connected bidder.') ||
      status.error ||
      fees.error ||
      quote.quoteError ||
      assets.error ||
      (insufficient && 'Insufficient balance including fees.') ||
      (selected &&
        !review &&
        (fees.isLoading || quote.isQuoting) &&
        'Getting quote…') ||
      '',
    label: status.finalizationError
      ? 'Verify delivery'
      : check
        ? 'Check status'
        : mismatch
          ? 'Sign out'
          : !authenticated
            ? 'Sign in with wallet'
            : 'Confirm funding',
    allowed:
      ready &&
      !executing &&
      (check || !!status.finalizationError || !linked || payable),
    async act() {
      setError('')
      try {
        if (status.finalizationError) return flow.retryFinalization()
        if (check) return await flow.refreshStatus()
        if (mismatch) return await logout()
        if (!authenticated) return login()
        if (payable) await flow.submit()
      } catch (cause) {
        setError(
          cause instanceof Error ? cause.message : 'Could not fund this offer.',
        )
      }
    },
  }
}

async function submit() {
  if (submitting.value || !view.value?.allowed) return
  submitting.value = true
  try {
    await view.value.act()
  } finally {
    submitting.value = false
  }
}

function Controller() {
  const state = useReview()
  useLayoutEffect(() => {
    view.value = state
  })
  return null
}

let root: ReturnType<typeof createRoot>
onMounted(() => {
  root = createRoot(mount.value!)
  root.render(
    createElement(WagmiContext.Provider, {
      value: config,
      children: createElement(SpiceFlowProvider, {
        network: 'mainnet',
        mode: '7702',
        privy: 'spicenet',
        rpcOverrides: {
          1: new URL('/api/rpc', location.origin).href,
          99901: 'https://rpc.elysium.kinetiq.xyz',
        },
        children: createElement(Controller),
      }),
    }),
  )
})
onBeforeUnmount(() => root?.unmount())
</script>

<style scoped>
.funding {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--size-3);
  padding: var(--size-4);
  border: var(--border);
  background: var(--bg-elevated);
  overflow-wrap: anywhere;
  font-size: var(--font-sm);
}
h2,
p,
dl,
dd {
  margin: 0;
}
h2 {
  font-size: var(--font-lg);
  font-weight: normal;
}
dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--size-2);
}
dd {
  text-align: right;
}
select {
  width: 100%;
  min-width: 0;
  margin-top: var(--size-1);
}
footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--size-2);
}
</style>
