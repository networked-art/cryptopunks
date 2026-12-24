<template>
  <ClientOnly>
    <div class="place-flow">
      <OfferPlaceIntentControls
        :inert="!!funding || checking"
        v-model:quantity-mode="quantityMode"
        v-model:slot-count="slotCount"
        :min-slots="PLACE_OFFER_MIN_MULTI_SLOTS"
        :max-slots="PLACE_OFFER_MAX_SLOTS"
        @restart="resetIntentDraft"
      />

      <LazyOfferPlaceFunding
        v-if="funding && reader"
        :funding="funding"
        :client="reader"
        @back="funding = null"
        @funded="onFunded"
      />

      <OfferPlaceActionCard
        v-show="!funding"
        :inert="checking"
        :title="cardState.title"
        :primary-label="cardState.primaryLabel"
        :primary-disabled="cardState.primaryDisabled"
        @primary="actPrimary"
      >
        <OfferPlaceSlotTargetStep
          v-if="actionStep === 'target'"
          v-model="currentSlot"
          :size="size"
        />

        <OfferPlaceAmountStep
          v-else-if="actionStep === 'amount'"
          :draft="draft"
          :size="size"
        />

        <p
          v-if="visibleError"
          class="flow-error"
        >
          {{ visibleError }}
        </p>

        <template #secondary>
          <Button
            v-if="cardState.showBackButton"
            class="secondary"
            @click="goBack"
          >
            Back
          </Button>
        </template>

        <template #primary-prefix>
          <span
            v-if="cardState.footerSelection"
            class="footer-selection"
          >
            {{ cardState.footerSelection }}
          </span>
        </template>

        <template
          v-if="showAmountAction"
          #primary
        >
          <Button
            v-if="address && !isDev"
            class="secondary"
            :disabled="cardState.primaryDisabled || checking"
            @click="actPlace(true)"
          >
            {{ checking ? 'Checking…' : 'Fund with Spice Flow' }}
          </Button>
          <FormInputGroup class="amount-action">
            <EvmEthInput
              v-model="amountEth"
              v-model:wei="amountWei"
              :suffix="false"
              placeholder="10"
              aria-label="Offer amount in ETH"
              @keyup.enter="submitAmount"
            />
            <Button
              v-if="address"
              class="primary"
              :disabled="cardState.primaryDisabled"
              @click="actPrimary"
            >
              Place offer
            </Button>
            <EvmConnectDialog
              v-else
              class-name="primary"
            >
              Connect
            </EvmConnectDialog>
          </FormInputGroup>
        </template>
      </OfferPlaceActionCard>
      <p
        v-if="notice && !funding"
        role="status"
      >
        {{ notice }}
      </p>
    </div>

    <EvmTransactionFlowDialog
      ref="transactionDialogRef"
      :text="transactionText"
      :auto-close-success="false"
      keep-open
      skip-confirmation
      @complete="onComplete"
      @cancel="pendingOffer = null"
    >
      <template #actions="{ step, cancel }">
        <template v-if="step === 'complete'">
          <Button
            class="secondary"
            @click="onClickNewOffer(cancel)"
          >
            {{ lastOfferId === null ? 'Close' : 'New offer' }}
          </Button>
          <Button
            class="primary"
            :disabled="lastOfferId === null"
            @click="onClickViewOffer(cancel)"
          >
            View offer
          </Button>
        </template>
      </template>
    </EvmTransactionFlowDialog>
  </ClientOnly>
</template>

<script setup lang="ts">
import { type ContractWritePlan } from '@networked-art/punks-sdk'
import { getPublicClient } from '@wagmi/core'
import { useConfig, useConnection } from '@wagmi/vue'
import {
  offerCost,
  placedOfferId,
  type Funding,
  type Offer,
} from '~/utils/offerFunding'
import { type PublicClient, type Hash, type TransactionReceipt } from 'viem'
import {
  PLACE_OFFER_DIFFERENT_TARGET_ERROR,
  PLACE_OFFER_MAX_SLOTS,
  PLACE_OFFER_MIN_MULTI_SLOTS,
  PLACE_OFFER_SLOT_ID_LIMIT_ERROR,
  buildPlaceOfferDraft,
  createPlaceOfferSlotDraft,
  itemLabel,
  type PlaceOfferDraft,
  type PlaceOfferQuantityMode,
  type PlaceOfferSlotDraft,
} from '~/composables/usePlaceOfferDraft'
import { OFFER_SLOT_TEXT, formatOfferTraitTitle } from '~/utils/offerSlotText'

type ActionStep = 'target' | 'amount'
type PlaceOfferResult = {
  tx: Hash
  offerId: bigint | null
}

withDefaults(
  defineProps<{
    size?: number
  }>(),
  { size: 72 },
)
const emit = defineEmits<{
  placed: [result: PlaceOfferResult]
}>()

const { sdk } = usePunksSdk()
const { execute } = useWritePlan()
const { address, chainId } = useConnection()
const config = useConfig()
const isDev = import.meta.dev
const reader = computed(
  () => getPublicClient(config, { chainId: 1 }) as PublicClient | undefined,
)
const checking = ref(false)
const funding = shallowRef<Funding | null>(null)
const funded = shallowRef<Offer | null>(null)
const notice = ref('')
let pendingOffer: Offer | null = null

const quantityMode = ref<PlaceOfferQuantityMode>('one')
const actionStep = ref<ActionStep>('target')
const amountEth = ref('')
const amountWei = ref<bigint | null>(null)
const error = ref<string | null>(null)
const slotCount = ref(PLACE_OFFER_MIN_MULTI_SLOTS)
const activeSlotIndex = ref(0)
const slotDrafts = ref<PlaceOfferSlotDraft[]>([createPlaceOfferSlotDraft()])
const lastOfferId = ref<bigint | null>(null)
const router = useRouter()

const transactionText = ref<{
  title?: Record<string, string>
  lead?: Record<string, string>
  action?: Record<string, string>
}>({})
type TransactionDialogRef = {
  initializeRequest: (request?: () => Promise<Hash>) => void
} | null
const transactionDialogRef = ref<TransactionDialogRef>(null)

const activeSlotCount = computed(() =>
  quantityMode.value === 'multiple' ? slotCount.value : 1,
)
const activeSlots = computed(() =>
  slotDrafts.value.slice(0, activeSlotCount.value),
)
const draft = computed(() =>
  buildPlaceOfferDraft({
    quantityMode: quantityMode.value,
    slots: activeSlots.value,
  }),
)
const currentSlot = computed({
  get: () =>
    slotDrafts.value[activeSlotIndex.value] ?? createPlaceOfferSlotDraft(),
  set: (slot: PlaceOfferSlotDraft) => {
    const next = [...slotDrafts.value]
    next[activeSlotIndex.value] = slot
    slotDrafts.value = next
  },
})
const currentSlotDraft = computed(() =>
  buildPlaceOfferDraft({
    quantityMode: 'one',
    slots: [currentSlot.value],
  }),
)
const targetProgressDraft = computed(() =>
  buildPlaceOfferDraft({
    quantityMode: activeSlotIndex.value > 0 ? 'multiple' : 'one',
    slots: activeSlots.value.slice(0, activeSlotIndex.value + 1),
  }),
)
const isSingleCollectionTargetStep = computed(
  () =>
    actionStep.value === 'target' &&
    quantityMode.value === 'one' &&
    currentSlot.value.targetMode === 'any',
)
const showAmountAction = computed(
  () => actionStep.value === 'amount' || isSingleCollectionTargetStep.value,
)
const slotValidationError = computed(() => validateDraftSlots(draft.value))
const currentSlotValidationError = computed(() =>
  validateDraftSlots(currentSlotDraft.value),
)
const targetProgressValidationError = computed(() => {
  if (activeSlotIndex.value === 0) return null
  if (!targetProgressDraft.value.canPlaceOffer) {
    return targetProgressDraft.value.error ?? null
  }
  return validateDraftSlots(targetProgressDraft.value)
})
const canUseDraft = computed(
  () => draft.value.canPlaceOffer && !slotValidationError.value,
)
const canUseCurrentSlot = computed(
  () =>
    currentSlotDraft.value.canPlaceOffer &&
    !currentSlotValidationError.value &&
    !targetProgressValidationError.value,
)
const isFinalTargetStep = computed(
  () =>
    actionStep.value === 'target' &&
    activeSlotIndex.value >= activeSlotCount.value - 1,
)
const cardState = computed(() => {
  if (actionStep.value === 'target') {
    if (isSingleCollectionTargetStep.value) {
      return {
        title: targetStepTitle(),
        primaryLabel: 'Place offer',
        primaryDisabled: !canUseDraft.value || !amountWei.value,
        showBackButton: false,
        footerSelection: '',
      }
    }

    return {
      title: targetStepTitle(),
      primaryLabel: isFinalTargetStep.value ? 'Review' : 'Continue',
      primaryDisabled:
        !canUseCurrentSlot.value ||
        (isFinalTargetStep.value && !canUseDraft.value),
      showBackButton: activeSlotIndex.value > 0,
      footerSelection: targetFooterSelection(),
    }
  }

  return {
    title: amountStepTitle(),
    primaryLabel: 'Place offer',
    primaryDisabled: !canUseDraft.value || !amountWei.value,
    showBackButton: true,
    footerSelection: '',
  }
})
const visibleError = computed(() => {
  if (error.value) return error.value
  if (actionStep.value === 'target') {
    if (!currentSlotDraft.value.canPlaceOffer) {
      return visibleSlotDraftError(currentSlotDraft.value.error)
    }
    if (currentSlotValidationError.value)
      return currentSlotValidationError.value
    if (targetProgressValidationError.value) {
      return visibleSlotDraftError(targetProgressValidationError.value)
    }
    if (isFinalTargetStep.value && !canUseDraft.value) {
      return visibleSlotDraftError(
        draft.value.error ?? slotValidationError.value,
      )
    }
    return null
  }
  if (!canUseDraft.value) return draft.value.error ?? slotValidationError.value
  return null
})

function actPrimary() {
  error.value = null

  if (actionStep.value === 'target') {
    if (isSingleCollectionTargetStep.value) {
      if (!canUseDraft.value || !amountWei.value) return
      actPlace()
      return
    }

    if (!canUseCurrentSlot.value) return
    if (activeSlotIndex.value < activeSlotCount.value - 1) {
      activeSlotIndex.value += 1
      return
    }
    if (!canUseDraft.value) return
    actionStep.value = 'amount'
    return
  }

  if (actionStep.value === 'amount') {
    if (!canUseDraft.value || !amountWei.value) return
    actPlace()
  }
}

function submitAmount() {
  if (!address.value) return
  actPrimary()
}

function goBack() {
  error.value = null

  if (actionStep.value === 'amount') {
    activeSlotIndex.value = Math.max(0, activeSlotCount.value - 1)
    actionStep.value = 'target'
    return
  }

  if (actionStep.value === 'target' && activeSlotIndex.value > 0) {
    activeSlotIndex.value -= 1
  }
}

watch([address, amountWei, draft], () => {
  funding.value = null
  notice.value = ''
})

function onFunded() {
  const order = funding.value
  if (!order || order.bidder !== address.value) return
  funded.value = order
  funding.value = null
  notice.value = 'ETH received. Confirm Place offer separately in your wallet.'
}

async function actPlace(fund = false) {
  if (!address.value || checking.value || funding.value || pendingOffer) return
  const bidder = address.value
  notice.value = ''
  error.value = null
  lastOfferId.value = null
  const wei = amountWei.value
  if (!wei) {
    error.value = 'Enter an offer amount greater than zero.'
    return
  }
  if (!canUseDraft.value) {
    error.value =
      draft.value.error ?? slotValidationError.value ?? 'Choose a valid offer.'
    return
  }

  let plan: ContractWritePlan
  try {
    plan = sdk.value.offers.preparePlace({
      amountWei: wei,
      slots: draft.value.slots,
    })
  } catch (e) {
    error.value = (e as Error).message
    return
  }

  const offer = { bidder, amount: wei, plan }
  if (fund) {
    const client = reader.value
    if (!client || chainId.value !== 1) {
      error.value = 'Switch to Ethereum before funding.'
      return
    }
    checking.value = true
    try {
      const cost = await offerCost(client, offer)
      if (
        address.value !== bidder ||
        amountWei.value !== wei ||
        chainId.value !== 1
      )
        return
      if (cost.shortfall === 0n) {
        notice.value =
          'Your wallet already covers this offer and the gas reserve.'
        return
      }
      funding.value = { ...offer, ...cost }
    } catch {
      error.value =
        'Could not check the Ethereum balance and offer fee. Try again.'
    } finally {
      checking.value = false
    }
    return
  }

  if (funded.value && funded.value.bidder !== bidder) {
    error.value = 'Reconnect the wallet you funded before placing this offer.'
    return
  }
  pendingOffer = offer
  transactionText.value = {
    title: {
      confirm: 'Place purchase offer',
      waiting: 'Place purchase offer',
      complete: 'Checking offer',
    },
    lead: {
      confirm: plan.description,
      complete: 'Checking the auction receipt…',
    },
    action: { confirm: 'Place offer' },
  }
  let sent: Promise<Hash> | undefined
  transactionDialogRef.value?.initializeRequest(async () => {
    if (sent) return sent
    if (funded.value) {
      const client = reader.value
      if (!client || chainId.value !== 1)
        throw new Error('Switch back to Ethereum.')
      const cost = await offerCost(client, offer)
      if (cost.balance < wei + cost.fee)
        throw new Error('Check your ETH balance including gas.')
    }
    if (address.value !== bidder || pendingOffer !== offer)
      throw new Error('Reconnect the bidding wallet.')
    // A receipt retry should only wait on the original wallet request.
    sent ??= execute(plan, bidder, funded.value ? 1 : undefined).catch(
      (cause) => {
        sent = undefined
        throw cause
      },
    )
    return sent
  })
}

function onComplete(receipt: TransactionReceipt) {
  const offerId = pendingOffer && placedOfferId(receipt, pendingOffer)
  pendingOffer = null
  if (!offerId) {
    transactionText.value = {
      title: { complete: 'Offer not verified' },
      lead: { complete: 'Check the auction receipt before trying again.' },
    }
    return
  }
  transactionText.value = {
    title: { complete: 'Offer placed' },
    lead: { complete: `Purchase offer #${offerId} confirmed.` },
  }
  funded.value = null
  lastOfferId.value = offerId
  resetFlow()
  emit('placed', {
    tx: receipt.transactionHash as Hash,
    offerId,
  })
}

function onClickNewOffer(cancel: () => void) {
  lastOfferId.value = null
  cancel()
}

function onClickViewOffer(cancel: () => void) {
  const id = lastOfferId.value
  if (id === null) return
  cancel()
  void router.push(`/purchase-offers/${id}`)
}

function resetFlow() {
  quantityMode.value = 'one'
  actionStep.value = 'target'
  amountEth.value = ''
  error.value = null
  slotCount.value = PLACE_OFFER_MIN_MULTI_SLOTS
  activeSlotIndex.value = 0
  slotDrafts.value = [createPlaceOfferSlotDraft()]
}

function resetIntentDraft() {
  funded.value = null
  actionStep.value = 'target'
  amountEth.value = ''
  amountWei.value = null
  error.value = null
  activeSlotIndex.value = 0
  slotDrafts.value = createSlotDrafts(activeSlotCount.value)
}

function targetStepTitle() {
  return quantityMode.value === 'multiple'
    ? itemLabel(activeSlotIndex.value)
    : 'Target'
}

function amountStepTitle() {
  const singleSlot =
    draft.value.slotSummaries.length === 1 ? draft.value.slotSummaries[0] : null
  if (singleSlot?.displayKind === 'criteria' && singleSlot.title) {
    const label =
      singleSlot.criteriaKind === 'group'
        ? OFFER_SLOT_TEXT.traitGroup
        : OFFER_SLOT_TEXT.traitOffer
    return `${label}: ${formatOfferTraitTitle(singleSlot.title)}`
  }
  if (singleSlot?.displayKind === 'selection') {
    if (singleSlot.previewIds.length === 1) return singleSlot.title

    return OFFER_SLOT_TEXT.selectionOffer
  }
  if (draft.value.title) return draft.value.title
  if (quantityMode.value === 'multiple') return 'Multiple Punks'
  return 'Set Amount'
}

function slotFooterSelection(value: PlaceOfferDraft) {
  if (!value.title) return ''
  const slot = value.slotSummaries[0]
  return [value.title, slot?.detail ?? ''].filter(Boolean).join(' · ')
}

function targetFooterSelection() {
  if (currentSlotDraft.value.error === PLACE_OFFER_SLOT_ID_LIMIT_ERROR) {
    return PLACE_OFFER_SLOT_ID_LIMIT_ERROR
  }
  if (
    targetProgressValidationError.value === PLACE_OFFER_DIFFERENT_TARGET_ERROR
  ) {
    return PLACE_OFFER_DIFFERENT_TARGET_ERROR
  }
  if (
    isFinalTargetStep.value &&
    draft.value.error === PLACE_OFFER_DIFFERENT_TARGET_ERROR
  ) {
    return PLACE_OFFER_DIFFERENT_TARGET_ERROR
  }

  return slotFooterSelection(currentSlotDraft.value)
}

function visibleSlotDraftError(message: string | null | undefined) {
  if (
    !message ||
    message.startsWith('Choose ') ||
    message === PLACE_OFFER_DIFFERENT_TARGET_ERROR ||
    message === PLACE_OFFER_SLOT_ID_LIMIT_ERROR ||
    message === 'Select Punks or criteria.' ||
    message === 'Select trait criteria.'
  ) {
    return null
  }
  return message
}

function validateDraftSlots(value: PlaceOfferDraft) {
  if (!value.canPlaceOffer) return value.error ?? null
  try {
    for (const slot of value.slots) sdk.value.offers.slot(slot)
    return null
  } catch (e) {
    return (e as Error).message
  }
}

function createSlotDrafts(count: number) {
  const nextCount = Math.min(
    PLACE_OFFER_MAX_SLOTS,
    Math.max(1, Math.trunc(count)),
  )
  return Array.from({ length: nextCount }, () => createPlaceOfferSlotDraft())
}
</script>

<style scoped>
.place-flow {
  display: flex;
  flex-direction: column;
}

.flow-error {
  margin: var(--size-3) 0 0;
  color: var(--accent);
  font-size: var(--font-sm);
}

.footer-selection {
  min-width: 0;
  color: var(--text-muted);
  font-size: var(--font-xs);
  overflow-wrap: anywhere;
  text-align: right;
  text-transform: uppercase;
  white-space: normal;
}

.amount-action {
  flex: 0 1 auto;
  inline-size: min(100%, 25ch);
}

.amount-action :deep(.amount-input:has(+ button)),
.amount-action :deep(.amount-input:has(+ .button)) {
  border-start-end-radius: 0 !important;
  border-end-end-radius: 0 !important;
}

.amount-action :deep(.amount-input + button),
.amount-action :deep(.amount-input + .button) {
  border-start-start-radius: 0 !important;
  border-end-start-radius: 0 !important;
}

.amount-action :deep(button) {
  flex: 0 0 auto;
  white-space: nowrap;
}
</style>
