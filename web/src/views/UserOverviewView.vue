<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import QRCode from 'qrcode'
import { UiTag } from '../components/ui'
import MetricCard, { type Metric } from '../components/MetricCard.vue'
import LazyEChart from '../components/LazyEChart.vue'
import { useBreakpoint } from '../composables/useBreakpoint'
import { useMessage } from '../composables/useMessage'
import { api, errMsg } from '../api/client'
import { useAuthStore } from '../stores/auth'
import { formatTime, formatUsd } from '../utils'
import BrandLogo from '../components/BrandLogo.vue'
import SubscriptionPlanCard from '../components/SubscriptionPlanCard.vue'
import RechargeAmountPicker from '../components/RechargeAmountPicker.vue'
import SubscriptionUsageMeters from '../components/SubscriptionUsageMeters.vue'
import { formatSubscriptionUsage, isWaffoCheckoutUrl, type BillingPlan, type SubscriptionUsageWindow } from '../billing'

interface WalletTransaction {
  id: string
  type: string
  amount: number
  balanceAfter: number
  note: string | null
  createdAt: number
}

interface UsageLog {
  subscriptionPoints: number | null
  imageCount?: number
  videoSeconds?: number
  inputTokens?: number
  outputTokens?: number
  id: string
  ts: number
  provider: string
  model: string | null
  status: string
  errorCategory: string | null
  cost: number
}

interface UserUsageDay {
  day: string
  requests: number
  errors: number
  cost: number
}

interface UserFailureCategory {
  category: string
  count: number
}

interface PaymentOrder {
  id: string
  provider: string
  status: string
  amount: number
  paymentUrl: string | null
  paymentHtml: string | null
  providerAmount: string | null
  providerCurrency: string | null
  expiresAt: number
  paidAt: number | null
  createdAt: number
}

interface Subscription {
  id: string
  planName: string | null
  groupName: string | null
  status: string
  expiresAt: number
  dailyRemaining: number | null
  weeklyRemaining: number | null
  monthlyRemaining: number | null
  paymentProvider: 'wallet' | 'waffo'
  renewalStatus: string | null
  quotaMode: 'spend' | 'usage'
  usageWindows: SubscriptionUsageWindow[]
}

interface UsageSummary {
  requests24h: number
  tokens24h: number
  cost24h: number
  requests30d: number
  tokens30d: number
  cost30d: number
  requestsTotal: number
  success30d: number
}

type StorePlan = BillingPlan
interface SubscriptionCheckout { id: string; status: string; checkoutUrl: string | null; expiresAt: number }

const message = useMessage()
const router = useRouter()
const { width: viewportWidth } = useBreakpoint()
const loading = ref(true)
const creatingOrder = ref(false)
const showRecharge = ref(false)
const showPaymentQr = ref(false)
const showRedeem = ref(false)
const redeeming = ref(false)
const redeemInput = ref('')
const showStore = ref(false)
const purchasingId = ref<string | null>(null)
const subscriptions = ref<Subscription[]>([])
const storePlans = ref<StorePlan[]>([])
const storeLoading = ref(false)
const storeError = ref('')
const waffoTestMode = ref(false)
const subscriptionCheckout = ref<SubscriptionCheckout | null>(null)
const checkingSubscription = ref(false)
const refreshingUsage = ref(false)
let usageRefreshTimer: ReturnType<typeof setInterval> | undefined
const rechargeAmount = ref(10)
type PaymentProvider = 'manual' | 'alipay' | 'alipay_web' | 'wechat'
const selectedProvider = ref<PaymentProvider>('manual')
const availableProviders = ref<PaymentProvider[]>(['manual'])
const onlinePaymentsEnabled = ref(true)
const currentPaymentOrder = ref<PaymentOrder | null>(null)
const checkoutCnyAmount = computed(() => currentPaymentOrder.value?.providerCurrency === 'CNY'
  ? currentPaymentOrder.value.providerAmount
  : null)
const paymentQrDataUrl = ref('')
const paymentQrLoading = ref(false)
const paymentQrError = ref('')
const queryingPayment = ref(false)
const auth = useAuthStore()
const user = computed(() => auth.profile)
let loadId = 0
const transactions = ref<WalletTransaction[]>([])
const usageLogs = ref<UsageLog[]>([])
const paymentOrders = ref<PaymentOrder[]>([])
const summary = ref<UsageSummary | null>(null)
const dailyUsage = ref<UserUsageDay[]>([])
const failureCategories = ref<UserFailureCategory[]>([])
const recentFailures = ref<UsageLog[]>([])
const dailyLoading = ref(true)
const failuresLoading = ref(true)
const dailyError = ref(false)
const failuresError = ref(false)
const trendDays = ref<7 | 30>(7)
const trendMetric = ref<'cost' | 'requests'>('cost')
const trendRanges = [7, 30] as const

const orderHistoryOpen = ref(false)
const orderHistoryPage = ref(1)
const orderHistoryTotal = ref(0)
const orderHistoryLoading = ref(false)
const orderHistory = ref<PaymentOrder[]>([])
const paymentStatus = (status: string) => ({ paid: '已入账', pending: '待支付', canceled: '已取消', expired: '已过期' } as Record<string, string>)[status] || status
const walletType = (type: string) => ({ usage: '调用扣费', credit: '充值入账', debit: '余额扣款', refund: '退款' } as Record<string, string>)[type] || type
function recentUsage(row: UsageLog) {
  if (row.videoSeconds) return `${row.videoSeconds} 秒视频`
  if (row.imageCount) return `${row.imageCount} 张图片`
  const tokens = (row.inputTokens || 0) + (row.outputTokens || 0)
  return tokens ? `${tokens.toLocaleString()} Tokens` : '—'
}
async function loadOrderHistory() {
  orderHistoryLoading.value = true
  try {
    const { data } = await api.get('/users/payment-orders', { params: { page: orderHistoryPage.value, pageSize: 20 } })
    orderHistory.value = data.orders; orderHistoryTotal.value = data.total
  } catch (error) { message.error(errMsg(error)) }
  finally { orderHistoryLoading.value = false }
}
function openOrderHistory() { orderHistoryOpen.value = true; void loadOrderHistory() }
watch(orderHistoryPage, loadOrderHistory)

const emptySummary: UsageSummary = {
  requests24h: 0,
  tokens24h: 0,
  cost24h: 0,
  requests30d: 0,
  tokens30d: 0,
  cost30d: 0,
  requestsTotal: 0,
  success30d: 0,
}

const stat = computed(() => summary.value ?? emptySummary)

const successRate30d = computed(() => {
  const { requests30d, success30d } = stat.value
  if (requests30d <= 0) return null
  return (success30d / requests30d) * 100
})

const activeSubscriptions = computed(
  () => subscriptions.value.filter((s) => s.status === 'active').length,
)

const trendRows = computed(() => dailyUsage.value.slice(-trendDays.value))
const compactChart = computed(() => viewportWidth.value < 480)
const chartHeight = computed(() => viewportWidth.value < 640 ? '208px' : '248px')
const todayFailures = computed(() => dailyUsage.value.at(-1)?.errors ?? 0)
const todayRequests = computed(() => dailyUsage.value.at(-1)?.requests ?? 0)
const trendOption = computed(() => ({
  grid: { left: compactChart.value ? 12 : 56, right: compactChart.value ? 10 : 20, top: 20, bottom: 32 },
  tooltip: {
    trigger: 'axis',
    valueFormatter: (value: number) => trendMetric.value === 'cost' ? formatUsd(value) : `${formatNumber(value)} 次`,
  },
  xAxis: {
    type: 'category',
    boundaryGap: false,
    data: trendRows.value.map((row) => compactChart.value ? `${Number(row.day.slice(5, 7))}/${Number(row.day.slice(8))}` : row.day.slice(5)),
    axisLine: { lineStyle: { color: '#e2e4de' } },
    axisLabel: { color: '#636a75', fontSize: 11, interval: compactChart.value ? (trendDays.value === 7 ? 1 : 6) : (trendDays.value === 7 ? 0 : 4) },
  },
  yAxis: {
    type: 'value',
    minInterval: trendMetric.value === 'requests' ? 1 : undefined,
    axisLabel: { show: !compactChart.value, color: '#636a75', fontSize: 11, formatter: (value: number) => trendMetric.value === 'cost' ? `$${value}` : formatNumber(value) },
    splitLine: { lineStyle: { color: '#e9ebe5', type: 'dashed' } },
  },
  series: [{
    type: 'line',
    data: trendRows.value.map((row) => trendMetric.value === 'cost' ? row.cost : row.requests),
    smooth: true,
    symbol: 'circle',
    symbolSize: trendDays.value === 7 ? 6 : 4.5,
    showSymbol: true,
    cursor: 'pointer',
    lineStyle: { color: '#1f4fe0', width: 2.2 },
    itemStyle: { color: '#fff', borderColor: '#1f4fe0', borderWidth: 2 },
    areaStyle: { color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
      colorStops: [{ offset: 0, color: 'rgba(31, 79, 224, 0.16)' }, { offset: 1, color: 'rgba(31, 79, 224, 0.01)' }],
    } },
  }],
}))

type DashboardNotice = { key: string; title: string; detail: string; action: 'recharge' | 'store' | 'subscription' | 'orders'; actionLabel: string }
const notices = computed<DashboardNotice[]>(() => {
  if (!user.value) return []
  const items: DashboardNotice[] = []
  const now = Date.now()
  const active = subscriptions.value.filter((sub) => sub.status === 'active')
  if (active.length === 0 && user.value.balance < 5) {
    items.push({ key: 'balance', title: user.value.balance <= 0 ? '钱包余额已用尽' : '钱包余额低于 $5', detail: '充值后可继续使用按量计费服务。', action: 'recharge', actionLabel: '去充值' })
  }
  const expiring = active.find((sub) => sub.expiresAt > now && sub.expiresAt <= now + 7 * 86_400_000)
  if (expiring) {
    const daysLeft = Math.ceil((expiring.expiresAt - now) / 86_400_000)
    items.push({ key: 'expiry', title: `${expiring.planName || '订阅'}即将到期`, detail: daysLeft <= 1 ? '将在 24 小时内到期。' : `还有 ${daysLeft} 天到期。`, action: 'store', actionLabel: '查看套餐' })
  }
  const exhausted = active.find((sub) => sub.quotaMode === 'usage'
    ? sub.usageWindows.some(window => window.remaining === 0)
    : sub.dailyRemaining === 0 || sub.weeklyRemaining === 0 || sub.monthlyRemaining === 0)
  if (exhausted) {
    items.push({ key: 'quota', title: `${exhausted.planName || '订阅'}额度已用尽`, detail: '查看当前额度或选择其他套餐。', action: 'subscription', actionLabel: '查看订阅' })
  }
  const pendingOrders = paymentOrders.value.filter((order) => order.status === 'pending' && order.expiresAt > now)
  if (pendingOrders.length) {
    items.push({ key: 'orders', title: '最近有充值订单待支付', detail: '请在订单有效期内完成支付。', action: 'orders', actionLabel: '查看订单' })
  }
  return items
})

function handleNotice(action: DashboardNotice['action']) {
  if (action === 'recharge') showRecharge.value = true
  else if (action === 'store') void openStore()
  else if (action === 'orders') openOrderHistory()
  else document.getElementById('my-subscriptions')?.scrollIntoView({ behavior: 'smooth' })
}

function openFailures() {
  void router.push({ name: 'user-usage', query: { status: 'error' } })
}

function openTrendDay(index: number) {
  const day = trendRows.value[index]?.day
  if (day) void router.push({ name: 'user-usage', query: { from: day, to: day } })
}

async function loadInsights() {
  dailyLoading.value = true
  failuresLoading.value = true
  const [dailyResult, failuresResult] = await Promise.allSettled([
    api.get<{ daily: UserUsageDay[]; failureCategories: UserFailureCategory[] }>('/users/usage/daily', { params: { days: 30 } }),
    api.get<{ logs: UsageLog[] }>('/users/usage', { params: { pageSize: 3, status: 'error' } }),
  ])
  dailyError.value = dailyResult.status === 'rejected'
  failuresError.value = failuresResult.status === 'rejected'
  if (dailyResult.status === 'fulfilled') {
    dailyUsage.value = dailyResult.value.data.daily
    failureCategories.value = dailyResult.value.data.failureCategories
  }
  if (failuresResult.status === 'fulfilled') recentFailures.value = failuresResult.value.data.logs
  dailyLoading.value = false
  failuresLoading.value = false
}

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

const metricCards = computed<Metric[]>(() => [
  {
    label: '今日请求',
    icon: 'chart',
    value: formatNumber(stat.value.requests24h),
    hint: `累计 ${formatNumber(stat.value.requestsTotal)} 次`,
  },
  {
    label: '今日按量费用',
    icon: 'dollar',
    value: formatUsd(stat.value.cost24h),
    hint: '订阅额度消耗另计',
  },
  {
    label: '近 30 天按量费用',
    icon: 'calendar',
    value: formatUsd(stat.value.cost30d),
    hint: `${formatNumber(stat.value.requests30d)} 次请求 · 包含图片与视频`,
  },
  {
    label: '近 30 天成功率',
    icon: 'success',
    value: successRate30d.value == null ? '—' : `${successRate30d.value.toFixed(1)}%`,
    hint:
      successRate30d.value == null
        ? '暂无请求'
        : `成功 ${formatNumber(stat.value.success30d)} / ${formatNumber(stat.value.requests30d)}`,
  },
])

const providerLabels: Record<string, string> = {
  manual: '线下转账',
  alipay: '支付宝',
  alipay_web: '支付宝网页支付',
  wechat: '微信支付',
}

async function loadUsage(id: number) {
  try {
    const params: Record<string, unknown> = { pageSize: 8 }
    const usageRes = await api.get('/users/usage', { params })
    if (id === loadId) usageLogs.value = usageRes.data.logs
  } catch (e) {
    message.error(errMsg(e))
  }
}

async function load() {
  const id = ++loadId
  const apply = auth.beginProfileRead()
  loading.value = true
  try {
    const [walletRes, ordersRes, providersRes, subsRes, summaryRes] = await Promise.all([
      api.get('/users/wallet'),
      api.get('/users/payment-orders', { params: { pageSize: 8 } }),
      api.get('/users/payment-providers'),
      api.get('/users/subscriptions'),
      api.get('/users/usage/summary'),
    ])
    if (id !== loadId) return
    apply(walletRes.data.user)
    transactions.value = walletRes.data.transactions
    paymentOrders.value = ordersRes.data.orders
    if (currentPaymentOrder.value) {
      const refreshed = paymentOrders.value.find((order) => order.id === currentPaymentOrder.value?.id)
      if (refreshed) {
        const becamePaid = currentPaymentOrder.value.status !== 'paid' && refreshed.status === 'paid'
        currentPaymentOrder.value = refreshed
        if (becamePaid) {
          showPaymentQr.value = false
          message.success('支付已确认，充值金额已到账')
        }
      }
    }
    availableProviders.value = providersRes.data.providers
    onlinePaymentsEnabled.value = providersRes.data.onlinePaymentsEnabled !== false
    subscriptions.value = subsRes.data.subscriptions
    summary.value = summaryRes.data
    if (availableProviders.value.length > 0) {
      selectedProvider.value = availableProviders.value[0]!
    }
    await loadUsage(id)
  } catch (e) {
    if (id === loadId) message.error(errMsg(e))
  } finally {
    if (id === loadId) loading.value = false
  }
}


async function createRechargeOrder() {
  if (!Number.isFinite(rechargeAmount.value) || rechargeAmount.value <= 0) {
    message.warning('请输入有效金额')
    return
  }
  creatingOrder.value = true
  try {
    const { data } = await api.post('/users/payment-orders', {
      amount: rechargeAmount.value,
      provider: selectedProvider.value,
    })
    currentPaymentOrder.value = data.order
    showRecharge.value = false

    if (selectedProvider.value === 'alipay_web') {
      if (!data.order.paymentHtml) throw new Error('支付表单不可用，请检查支付宝网页支付配置')
      submitAlipayPaymentForm(data.order.paymentHtml)
      return
    }
    if (selectedProvider.value === 'alipay' || selectedProvider.value === 'wechat') {
      showPaymentQr.value = true
      await generatePaymentQr(data.order)
      message.success('订单创建成功，请扫码支付')
    } else {
      message.success('充值订单已创建，请联系管理员完成入账')
    }

    await load()
  } catch (e) {
    message.error(errMsg(e, '创建订单失败'))
  } finally {
    creatingOrder.value = false
  }
}

function submitAlipayPaymentForm(paymentHtml: string) {
  const container = document.createElement('div')
  container.innerHTML = paymentHtml
  container.style.position = 'fixed'
  container.style.inset = '0'
  container.style.zIndex = '9999'
  container.style.background = '#fff'
  document.body.appendChild(container)
  const form = container.querySelector<HTMLFormElement>('form')
  if (!form) {
    container.remove()
    throw new Error('支付宝返回的支付表单无效')
  }
  form.submit()
}

async function generatePaymentQr(order: PaymentOrder) {
  paymentQrDataUrl.value = ''
  paymentQrError.value = ''
  if (!order.paymentUrl) {
    paymentQrError.value = '支付链接不可用，请重新创建订单'
    return
  }
  paymentQrLoading.value = true
  try {
    paymentQrDataUrl.value = await QRCode.toDataURL(order.paymentUrl, {
      width: 320,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#111827', light: '#ffffff' },
    })
  } catch {
    paymentQrError.value = '二维码生成失败，请打开支付链接完成付款'
  } finally {
    paymentQrLoading.value = false
  }
}

async function queryCurrentPayment() {
  const order = currentPaymentOrder.value
  if (!order) return
  queryingPayment.value = true
  try {
    const { data } = await api.post(`/users/payment-orders/${order.id}/query`, {})
    currentPaymentOrder.value = data.order
    if (data.order.status === 'paid') {
      showPaymentQr.value = false
      message.success('支付已确认，充值金额已到账')
    } else {
      message.info('支付宝尚未确认付款，请稍后再试')
    }
    await load()
  } catch (e) {
    message.error(errMsg(e, '查询支付状态失败'))
  } finally {
    queryingPayment.value = false
  }
}

async function redeem() {
  const code = redeemInput.value.trim()
  if (!code) {
    message.warning('请输入兑换码')
    return
  }
  redeeming.value = true
  try {
    const { data } = await api.post('/users/redeem', { code })
    showRedeem.value = false
    redeemInput.value = ''
    message.success(`兑换成功，到账 ${formatUsd(data.value)}`)
    await load()
  } catch (e) {
    message.error(errMsg(e, '兑换失败'))
  } finally {
    redeeming.value = false
  }
}

async function openStore() {
  showStore.value = true
  storeLoading.value = true
  storeError.value = ''
  try {
    const { data } = await api.get('/users/subscription-plans')
    storePlans.value = data.plans
    waffoTestMode.value = data.waffo?.mode === 'test' && data.waffo?.configured
  } catch (e) {
    storeError.value = errMsg(e, '加载套餐失败')
  } finally {
    storeLoading.value = false
  }
}

async function purchase(plan: StorePlan) {
  if (purchasingId.value) return
  purchasingId.value = plan.id
  try {
    if (plan.paymentProvider === 'waffo') {
      const { data } = await api.post('/users/subscriptions/checkout', { planId: plan.id })
      if (!data.checkout.checkoutUrl || !isWaffoCheckoutUrl(data.checkout.checkoutUrl)) throw new Error('invalid checkout URL')
      subscriptionCheckout.value = data.checkout
      sessionStorage.setItem(`mb_subscription_checkout:${user.value!.id}`, data.checkout.id)
      return
    }
    await api.post('/users/subscriptions/purchase', { planId: plan.id })
    message.success(`已开通「${plan.name}」`)
    showStore.value = false
    await load()
  } catch (e) {
    message.error(errMsg(e, '购买失败'))
  } finally {
    purchasingId.value = null
  }
}

async function checkSubscriptionPayment(silent = false) {
  const id = subscriptionCheckout.value?.id ?? (user.value ? sessionStorage.getItem(`mb_subscription_checkout:${user.value.id}`) : null)
  if (!id || checkingSubscription.value) return
  checkingSubscription.value = true
  try {
    const { data } = await api.get(`/users/subscription-checkouts/${encodeURIComponent(id)}`)
    subscriptionCheckout.value = data.checkout
    if (['active', 'canceling'].includes(data.checkout.status)) {
      sessionStorage.removeItem(`mb_subscription_checkout:${user.value!.id}`)
      subscriptionCheckout.value = null
      message.success('付款已确认，订阅已开通')
      await load()
    } else if (!silent) {
      message.info(data.checkout.status === 'expired' ? '支付会话已过期，请重新选择套餐' : '尚未收到付款确认，请稍后刷新')
    }
  } catch (e) {
    if (!silent) message.error(errMsg(e, '查询订阅状态失败'))
  } finally { checkingSubscription.value = false }
}

function refreshSubscriptionOnFocus() { void checkSubscriptionPayment(true) }

async function refreshSubscriptionUsage(silent = false) {
  if (refreshingUsage.value) return
  refreshingUsage.value = true
  try {
    const { data } = await api.get('/users/subscriptions', { timeout: 15_000 })
    subscriptions.value = data.subscriptions
  } catch (error) {
    if (!silent) message.error(errMsg(error, '刷新订阅用量失败'))
  } finally { refreshingUsage.value = false }
}

function remainLabel(sub: Subscription): string {
  const parts: string[] = []
  if (sub.dailyRemaining != null) parts.push(`日剩 $${sub.dailyRemaining.toFixed(2)}`)
  if (sub.weeklyRemaining != null) parts.push(`周剩 $${sub.weeklyRemaining.toFixed(2)}`)
  if (sub.monthlyRemaining != null) parts.push(`月剩 $${sub.monthlyRemaining.toFixed(2)}`)
  return parts.length ? parts.join(' · ') : '额度不限'
}

onMounted(() => {
  void load().then(() => checkSubscriptionPayment(true))
  void loadInsights()
  window.addEventListener('focus', refreshSubscriptionOnFocus)
  usageRefreshTimer = setInterval(() => { if (document.visibilityState === 'visible') void refreshSubscriptionUsage(true) }, 60_000)
})
onUnmounted(() => {
  loadId++
  window.removeEventListener('focus', refreshSubscriptionOnFocus)
  clearInterval(usageRefreshTimer)
})
</script>

<template>
  <div class="user-overview">
    <UiSpin :show="loading">
      <div class="overview-hero">
        <UiCard class="wallet-card" :bordered="false">
          <svg class="wallet-pattern" viewBox="0 0 380 250" fill="none" aria-hidden="true">
            <path v-for="n in 24" :key="n" :d="`M60 ${265 + n*5}Q${300 + n*3} ${176 + n*6} ${320 + n*4} -15`" stroke="white" stroke-opacity=".18" />
          </svg>
          <span class="wallet-label">
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
              <path d="M3 8V6q0-2 2-2h13v4M3 7v11q0 2 2 2h14q2 0 2-2v-8q0-2-2-2H5Q3 8 3 6m18 6h-5a2 2 0 0 0 0 4h5"/>
            </svg>
            钱包余额
          </span>
          <strong>{{ user ? formatUsd(user.balance) : '—' }}</strong>
          <small class="wallet-hint">{{ activeSubscriptions }} 个生效订阅 · 按量调用从钱包扣费</small>
          <UiSpace class="wallet-actions" :size="8">
            <UiButton size="small" secondary @click="showRecharge = true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>
              充值
            </UiButton>
            <UiButton size="small" secondary @click="showRedeem = true">兑换码</UiButton>
          </UiSpace>
        </UiCard>
        <div class="grid grid-cols-2 gap-2.5 sm:gap-4">
          <MetricCard v-for="card in metricCards" :key="card.label" :metric="card" :loading="loading" />
        </div>
      </div>

      <UiCard v-if="notices.length" title="待处理事项" class="dashboard-notices" :bordered="false">
        <div class="notice-grid">
          <div v-for="notice in notices" :key="notice.key" class="notice-item">
            <div>
              <strong>{{ notice.title }}</strong>
              <p>{{ notice.detail }}</p>
            </div>
            <button type="button" @click="handleNotice(notice.action)">{{ notice.actionLabel }} →</button>
          </div>
        </div>
      </UiCard>

      <UiCard id="my-subscriptions" title="我的订阅" class="subscription-card" :bordered="false">
        <template #header-extra>
          <UiSpace class="subscription-actions" :size="8"><UiButton size="small" quaternary :loading="refreshingUsage" @click="refreshSubscriptionUsage()">刷新用量</UiButton><UiButton size="small" secondary type="primary" @click="openStore">套餐商店</UiButton></UiSpace>
        </template>
        <div v-if="!subscriptions.length" class="subscription-empty">
          暂无订阅。可前往套餐商店选购，或联系管理员分配。
        </div>
        <div v-for="sub in subscriptions" :key="sub.id" class="sub-row" :class="{ 'sub-row--usage': sub.quotaMode === 'usage' }">
          <div class="sub-info">
            <strong>{{ sub.planName || '套餐' }}</strong>
            <span class="subtext">{{ sub.groupName || '' }} · 到期 {{ formatTime(sub.expiresAt) }}</span>
            <span v-if="sub.paymentProvider === 'waffo'" class="subtext">{{ sub.renewalStatus === 'canceling' ? '已取消续订，当前已付费周期仍可使用' : sub.renewalStatus === 'past_due' ? '续费未成功，请在 Waffo 更新支付方式' : sub.status === 'active' ? '通过 Waffo 按月续订' : 'Waffo 订阅已结束' }} · <a class="subscription-manage-link" href="https://pancake.waffo.ai/buyer" target="_blank" rel="noopener noreferrer">管理订阅 ↗</a></span>
          </div>
          <SubscriptionUsageMeters v-if="sub.quotaMode === 'usage'" :windows="sub.usageWindows" :expired="sub.status !== 'active'" />
          <UiTag v-else size="small" :type="sub.status === 'active' ? 'success' : 'default'" :bordered="false">
            {{ sub.status === 'active' ? remainLabel(sub) : '已过期' }}
          </UiTag>
        </div>
      </UiCard>

      <div class="insight-grid">
        <UiCard title="用量趋势" :bordered="false">
          <div class="trend-controls">
            <div class="trend-segment" aria-label="时间范围">
              <button v-for="days in trendRanges" :key="days" type="button" :class="{ active: trendDays === days }" :aria-pressed="trendDays === days" @click="trendDays = days">近{{ days }}天</button>
            </div>
            <div class="trend-segment" aria-label="统计指标">
              <button type="button" :class="{ active: trendMetric === 'cost' }" :aria-pressed="trendMetric === 'cost'" @click="trendMetric = 'cost'">费用</button>
              <button type="button" :class="{ active: trendMetric === 'requests' }" :aria-pressed="trendMetric === 'requests'" @click="trendMetric = 'requests'">请求</button>
            </div>
          </div>
          <div v-if="dailyLoading" class="insight-placeholder">正在加载趋势…</div>
          <div v-else-if="dailyError" class="insight-placeholder">趋势暂时无法加载。</div>
          <div v-else-if="!trendRows.some((day) => day.requests > 0)" class="insight-placeholder">近 {{ trendDays }} 天暂无用量。</div>
          <LazyEChart v-else :option="trendOption" :height="chartHeight" @item-click="openTrendDay" />
          <div class="trend-footer">
            <span v-if="!dailyLoading && !dailyError && trendRows.some((day) => day.requests > 0)">点击数据点可查看当天明细</span>
            <button type="button" @click="router.push({ name: 'user-usage' })">查看用量流水 →</button>
          </div>
        </UiCard>
        <div class="grid min-w-0 content-start gap-4">
          <router-link class="mcp-link card" to="/app/mcp">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path d="m14 6 3-3a4 4 0 0 1 5 6l-4 4a4 4 0 0 1-6 0m-2 5-3 3a4 4 0 0 1-5-6l4-4a4 4 0 0 1 6 0M8 16l8-8"/>
            </svg>
            <div class="flex-1">
              <strong class="text-sm font-semibold">连接 MCP 应用</strong>
              <p class="mt-1 text-xs text-gray-500">授权应用只读查询余额和用量</p>
            </div>
            <span aria-hidden="true">→</span>
          </router-link>
          <UiCard title="失败概览" :bordered="false">
            <div v-if="dailyLoading" class="insight-placeholder short">正在加载失败统计…</div>
            <div v-else-if="dailyError" class="insight-placeholder short">失败统计暂时无法加载。</div>
            <div v-else class="failure-summary">
              <strong :class="todayFailures ? 'text-red-600' : 'text-emerald-600'">{{ todayFailures }}</strong>
              <span>今日失败请求</span>
              <small v-if="todayRequests">占今日请求的 {{ ((todayFailures / todayRequests) * 100).toFixed(1) }}%</small>
            </div>
            <div v-if="!dailyLoading && !dailyError && failureCategories.length" class="failure-top-category">
              今日主要原因：{{ failureCategories[0]?.category }}（{{ failureCategories[0]?.count }} 次）
            </div>
            <div class="failure-list-head">最近失败</div>
            <div v-if="failuresLoading" class="failure-empty">正在加载记录…</div>
            <div v-else-if="failuresError" class="failure-empty">失败记录暂时无法加载。</div>
            <div v-else-if="!recentFailures.length" class="failure-empty">暂无失败记录。</div>
            <div v-else class="failure-list">
              <div v-for="failure in recentFailures" :key="failure.id" class="failure-row">
                <div>
                  <strong>{{ failure.errorCategory || '请求失败' }}</strong>
                  <span>{{ failure.model || failure.provider }}</span>
                </div>
                <time>{{ formatTime(failure.ts) }}</time>
              </div>
            </div>
            <button type="button" class="failure-link" @click="openFailures">查看全部失败记录 →</button>
          </UiCard>
        </div>
      </div>

      <UiCard title="最近记录" :bordered="false">
        <UiTabs>
          <UiTabPane name="usage" tab="用量">
            <p v-if="!usageLogs.length" class="py-4 text-sm text-gray-500">暂无调用记录</p>
            <div v-for="row in usageLogs.slice(0, 5)" :key="row.id" class="recent-summary-row">
              <div class="min-w-0"><strong>{{ row.model || row.provider }}</strong><p>{{ formatTime(row.ts) }} · {{ recentUsage(row) }}</p></div>
              <div class="shrink-0 text-right"><strong>{{ row.subscriptionPoints != null ? formatSubscriptionUsage(row.subscriptionPoints) : formatUsd(row.cost) }}</strong><p :class="row.status === 'success' ? 'text-emerald-600' : 'text-red-600'">{{ row.status === 'success' ? '成功' : '失败' }}</p></div>
            </div>
            <UiButton class="mt-3" quaternary @click="router.push('/app/usage')">查看全部用量 →</UiButton>
          </UiTabPane>
          <UiTabPane name="wallet" tab="钱包">
            <p v-if="!transactions.length" class="py-4 text-sm text-gray-500">暂无钱包流水</p>
            <div v-for="row in transactions.slice(0, 5)" :key="row.id" class="recent-summary-row"><div><strong>{{ walletType(row.type) }}</strong><p>{{ formatTime(row.createdAt) }}</p></div><strong>{{ formatUsd(row.amount) }}</strong></div>
            <UiButton class="mt-3" quaternary @click="router.push({ name: 'user-usage', query: { tab: 'wallet' } })">查看全部钱包流水 →</UiButton>
          </UiTabPane>
          <UiTabPane name="payments" tab="充值订单">
            <p v-if="!paymentOrders.length" class="py-4 text-sm text-gray-500">暂无充值订单</p>
            <div v-for="row in paymentOrders.slice(0, 5)" :key="row.id" class="recent-summary-row"><div><strong>{{ formatUsd(row.amount) }}</strong><p>{{ formatTime(row.createdAt) }}</p></div><span>{{ paymentStatus(row.status) }}</span></div>
            <UiButton class="mt-3" quaternary @click="openOrderHistory">查看全部充值订单 →</UiButton>
          </UiTabPane>
        </UiTabs>
      </UiCard>
    </UiSpin>

    <UiModal v-model:show="orderHistoryOpen" title="充值订单" :width="640">
      <p v-if="orderHistoryLoading" role="status" class="py-4 text-sm text-gray-500">正在加载订单…</p>
      <p v-else-if="!orderHistory.length" class="py-4 text-sm text-gray-500">暂无充值订单</p>
      <div v-for="row in orderHistory" :key="row.id" class="recent-summary-row"><div class="min-w-0"><strong>{{ formatUsd(row.amount) }}</strong><p>{{ formatTime(row.createdAt) }}</p><p class="break-all">{{ row.id }}</p></div><span>{{ paymentStatus(row.status) }}</span></div>
      <template #footer><UiPagination v-model:page="orderHistoryPage" :page-size="20" :item-count="orderHistoryTotal" :disabled="orderHistoryLoading" /></template>
    </UiModal>

    <UiModal v-model:show="showRecharge" title="按量充值" :width="500">
      <UiAlert v-if="!onlinePaymentsEnabled" type="info" class="mb-4">
        在线支付暂未开放，可使用线下转账或兑换码充值。
      </UiAlert>
      <UiForm label-placement="top">
        <RechargeAmountPicker v-model="rechargeAmount" />
        <UiFormItem label="自定义到账金额（USD）">
          <UiInputNumber v-model:value="rechargeAmount" :min="0.01" :precision="2" style="width: 100%" />
        </UiFormItem>
        <UiFormItem label="支付方式">
          <UiRadioGroup v-model:value="selectedProvider">
            <UiSpace vertical>
              <UiRadio v-for="p in availableProviders" :key="p" :value="p">
                {{ providerLabels[p] }}
              </UiRadio>
            </UiSpace>
          </UiRadioGroup>
        </UiFormItem>
      </UiForm>
      <template #footer>
        <UiSpace justify="end">
          <UiButton @click="showRecharge = false">取消</UiButton>
          <UiButton type="primary" :loading="creatingOrder" @click="createRechargeOrder">创建订单</UiButton>
        </UiSpace>
      </template>
    </UiModal>

    <UiModal v-model:show="showRedeem" title="兑换码充值" :width="420">
      <UiForm label-placement="top">
        <UiFormItem label="兑换码">
          <UiInput v-model:value="redeemInput" placeholder="输入兑换码" @keyup.enter="redeem" />
        </UiFormItem>
      </UiForm>
      <template #footer>
        <UiSpace justify="end">
          <UiButton @click="showRedeem = false">取消</UiButton>
          <UiButton type="primary" :loading="redeeming" @click="redeem">兑换</UiButton>
        </UiSpace>
      </template>
    </UiModal>

    <UiModal v-model:show="showStore" title="选择适合你的套餐" :width="1060">
      <div class="store-intro"><p>从轻量体验，到高频使用。</p><span>Waffo 按月自动续订，可在订阅管理中取消续订；税费以收银台显示为准。</span></div>
      <UiAlert v-if="!storeLoading && storePlans.length && storePlans.every(plan => plan.checkoutAvailable === false)" type="info" class="mb-4">当前套餐暂未开放购买，请联系管理员；按量调用可继续使用钱包余额。</UiAlert>
      <UiAlert v-if="waffoTestMode" type="warning" class="mb-4">当前为 Waffo 测试模式，请使用测试支付方式。</UiAlert>
      <UiAlert v-if="storeError" type="error" class="mb-4">{{ storeError }} <UiButton size="small" quaternary @click="openStore">重新加载</UiButton></UiAlert>
      <div v-if="subscriptionCheckout" class="subscription-checkout" role="status">
        <div><strong>{{ subscriptionCheckout.status === 'pending' ? '前往 Waffo 完成订阅' : subscriptionCheckout.status === 'expired' ? '支付会话已过期' : '订阅付款状态' }}</strong><p>付款确认后自动开通。返回此页可刷新订阅状态。</p></div>
        <div class="subscription-checkout-actions">
          <a v-if="subscriptionCheckout.status === 'pending' && subscriptionCheckout.checkoutUrl && isWaffoCheckoutUrl(subscriptionCheckout.checkoutUrl)" class="btn btn-primary" :href="subscriptionCheckout.checkoutUrl" target="_blank" rel="noopener noreferrer">打开 Waffo 收银台 ↗</a>
          <UiButton secondary :loading="checkingSubscription" @click="checkSubscriptionPayment()">刷新付款状态</UiButton>
        </div>
      </div>
      <div v-if="storeLoading" class="store-plan-grid" aria-busy="true" aria-label="正在加载套餐"><div v-for="n in 3" :key="n" class="store-skeleton" /></div>
      <p v-else-if="!storePlans.length && !storeError" class="sub-empty">暂无可购买的套餐。</p>
      <div v-else class="store-plan-grid">
        <SubscriptionPlanCard v-for="plan in storePlans" :key="plan.id" :plan="plan">
          <UiButton block :type="plan.name.toLowerCase() === 'pro' ? 'primary' : 'default'" :secondary="plan.name.toLowerCase() !== 'pro'" :loading="purchasingId === plan.id" :disabled="!!purchasingId || plan.checkoutAvailable === false" @click="purchase(plan)">
            {{ plan.checkoutAvailable === false ? '暂未开放订阅' : plan.paymentProvider === 'waffo' ? `订阅 ${plan.name}` : plan.price > 0 ? '余额购买' : '领取' }}
          </UiButton>
        </SubscriptionPlanCard>
      </div>
      <div class="store-footer"><p>加权套餐按订阅账户共享用量。达到任一上限后暂停新调用，等待窗口重置。按量充值用于钱包计费。</p><div><a href="https://pancake.waffo.ai/buyer" target="_blank" rel="noopener noreferrer">管理 Waffo 订阅 ↗</a><UiButton quaternary type="primary" @click="showStore = false; showRecharge = true">按量充值</UiButton></div></div>
    </UiModal>

    <UiModal v-model:show="showPaymentQr" title="账户充值" :width="520">
      <div
        v-if="currentPaymentOrder"
        class="checkout"
        :class="`checkout--${currentPaymentOrder.provider}`"
      >
        <div class="checkout-brand">
          <BrandLogo :size="38" />
          <span>
            <strong>Model Bridge</strong>
            <small>平台账户充值</small>
          </span>
          <UiTag size="small" type="success" :bordered="false">安全收银台</UiTag>
        </div>

        <div class="checkout-summary">
          <span>{{ checkoutCnyAmount ? '应付金额（人民币）' : '到账金额（USD）' }}</span>
          <strong>{{ checkoutCnyAmount ? `¥${checkoutCnyAmount}` : formatUsd(currentPaymentOrder.amount) }}</strong>
          <small v-if="checkoutCnyAmount">到账 {{ formatUsd(currentPaymentOrder.amount) }}</small>
          <small>{{ providerLabels[currentPaymentOrder.provider] }}扫码支付</small>
        </div>

        <div class="checkout-qr-stage">
          <div class="checkout-qr-frame" :aria-busy="paymentQrLoading">
            <span v-if="paymentQrLoading" class="spinner h-7 w-7" />
            <img
              v-else-if="paymentQrDataUrl"
              :src="paymentQrDataUrl"
              :alt="`${providerLabels[currentPaymentOrder.provider]}支付二维码`"
            >
            <div v-else class="checkout-qr-error">
              <strong>二维码暂不可用</strong>
              <span>{{ paymentQrError }}</span>
              <a
                v-if="currentPaymentOrder.paymentUrl"
                :href="currentPaymentOrder.paymentUrl"
                target="_blank"
                rel="noopener noreferrer"
              >打开支付页面</a>
            </div>
          </div>
          <p>使用{{ providerLabels[currentPaymentOrder.provider] }}扫描二维码完成付款</p>
        </div>

        <dl class="checkout-details">
          <div>
            <dt>订单号</dt>
            <dd>{{ currentPaymentOrder.id }}</dd>
          </div>
          <div>
            <dt>有效期至</dt>
            <dd>{{ formatTime(currentPaymentOrder.expiresAt) }}</dd>
          </div>
        </dl>

        <div class="checkout-notice">
          支付结果由订单系统核验，到账前请勿重复支付。
        </div>
      </div>
      <template #footer>
        <UiSpace justify="end">
          <UiButton @click="showPaymentQr = false">稍后支付</UiButton>
          <UiButton type="primary" :loading="queryingPayment" @click="queryCurrentPayment">我已支付，查询状态</UiButton>
        </UiSpace>
      </template>
    </UiModal>
  </div>
</template>

<style scoped>
.recent-summary-row { display: flex; justify-content: space-between; align-items: start; gap: 16px; padding: 12px 0; border-bottom: 1px solid #eff0ec; font-size: 13px; }
.recent-summary-row:last-of-type { border-bottom: 0; }
.recent-summary-row strong { overflow-wrap: anywhere; color: #111318; }
.recent-summary-row p { margin-top: 3px; font-size: 12px; color: #636a75; }
.dark .recent-summary-row { border-color: #272c35; }
.dark .recent-summary-row strong { color: #f7f7f5; }

.user-overview { width: 100%; max-width: 1440px; margin-inline: auto; }
.overview-hero { display: grid; grid-template-columns: minmax(276px, 1fr) minmax(0, 2fr); gap: 16px; margin-bottom: 16px; }
.wallet-card {
  position: relative; isolation: isolate; display: flex; flex-direction: column; overflow: hidden;
  color: #ffffff;
  background: linear-gradient(145deg, #111318 0%, #191e27 65%, #121821 100%);
  border: 1px solid #242934;
}
.wallet-card::before {
  content: '';
  position: absolute;
  inset: 0 0 auto;
  height: 3px;
  background: linear-gradient(90deg, #1f4fe0 0%, #0d8a7e 100%);
}
.wallet-pattern { position: absolute; right: 0; bottom: 0; height: 100%; z-index: -1; pointer-events: none; opacity: 0.45; }
.wallet-card :deep(.card-body) { display: flex; flex: 1; flex-direction: column; padding: 24px; }
.wallet-label { display: flex; gap: 8px; align-items: center; font-size: 13px; font-weight: 500; color: #c3c7bf; }
.wallet-card strong { margin-top: 16px; font-size: clamp(30px, 3vw, 42px); line-height: 1.12; letter-spacing: -.04em; font-weight: 750; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; color: #ffffff; }
.wallet-hint { margin-top: 8px; color: #8b919c; font-size: 12px; line-height: 1.6; }
.wallet-actions { margin-top: auto; padding-top: 22px; }
.wallet-actions :deep(.btn) { @apply min-h-9 border-white bg-white px-4 text-[13px] font-semibold text-gray-900 hover:bg-gray-100; }
.wallet-actions :deep(.btn:last-child) { @apply border-white/25 bg-white/10 text-white hover:border-white/40 hover:bg-white/15; }
.mcp-link { @apply flex items-center gap-3 p-5 text-gray-900 transition-colors hover:border-gray-300 hover:shadow-card-hover dark:text-white; }
.mcp-link svg { @apply text-bridge-600 dark:text-bridge-400; }
.subscription-card { margin-bottom: 16px; }
.subscription-card :deep(.card-header) { flex-wrap: wrap; }
.subscription-actions { margin-left: auto; }
.subscription-empty { @apply text-[13px] leading-relaxed text-gray-500 dark:text-dark-300; }
.records-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 600px), 1fr)); gap: 18px; }
.records-grid > .card { min-width: 0; }
.records-usage { grid-column: 1 / -1; }
.store-intro { margin-bottom: 23px; }
.store-intro p { font-size: 21px; font-weight: 600; letter-spacing: -.5px; margin-bottom: 8px; }
.store-intro span, .store-footer p { font-size: 12px; color: #71837b; line-height: 1.8; }
.store-plan-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 245px), 1fr)); gap: 16px; }
.store-skeleton { height: 440px; border-radius: 18px; background: #ecf1ee; }
.store-footer { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding-top: 20px; }
.store-footer > div { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
.store-footer a, .subscription-manage-link { color: theme(colors.primary.600); font-size: 12px; text-decoration: underline; text-underline-offset: 3px; }
.subscription-checkout { padding: 18px; border: 1px solid #98c4b8; border-radius: 12px; background: #f0faf5; margin-bottom: 20px; }
.subscription-checkout strong { font-size: 14px; }
.subscription-checkout p { margin-top: 6px; font-size: 12px; color: #5f7c71; }
.subscription-checkout-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
.dark .store-intro span, .dark .store-footer p { color: #a5bcb2; }
.dark .store-footer a, .dark .subscription-manage-link { color: #79d0b8; }
.dark .subscription-checkout { background: #1c352e; border-color: #456e5d; }
.dark .subscription-checkout p { color: #b7cfc1; }
.dark .store-skeleton { background: #1c352e; }
.dashboard-notices {
  margin-bottom: 18px;
}

.notice-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}

.notice-item {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid #fde68a;
  border-radius: 10px;
  background: #fffbeb;
}

.notice-item strong,
.failure-row strong {
  display: block;
  color: #0f172a;
  font-size: 13px;
}

.notice-item p {
  margin: 4px 0 0;
  color: #64748b;
  font-size: 12px;
}

.notice-item button,
.failure-link,
.trend-footer button {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: theme(colors.primary.600);
  cursor: pointer;
  font-size: 12px;
  font-weight: 700;
}

.notice-item button:hover,
.failure-link:hover,
.trend-footer button:hover {
  text-decoration: underline;
}

.insight-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.65fr) minmax(300px, 1fr);
  gap: 16px;
  margin-bottom: 16px;
}

.trend-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.trend-segment {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid #e2e4de;
  border-radius: 9px;
  background: #eff0ec;
}

.trend-segment button {
  padding: 4px 11px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #636a75;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1);
}

.trend-segment button.active {
  background: #ffffff;
  color: #111318;
  font-weight: 650;
  box-shadow: 0 1px 2px rgba(17, 19, 24, 0.08);
}

.trend-segment button:focus-visible,
.notice-item button:focus-visible,
.failure-link:focus-visible,
.trend-footer button:focus-visible {
  @apply outline-none ring-2 ring-primary-500/40;
}

.trend-footer {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
  color: #64748b;
  font-size: 12px;
}

.trend-footer button {
  margin-left: auto;
}

.insight-placeholder {
  display: grid;
  min-height: 248px;
  place-items: center;
  color: #94a3b8;
  font-size: 13px;
}

.insight-placeholder.short {
  min-height: 80px;
}

.failure-summary {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding-bottom: 14px;
  border-bottom: 1px solid #e2e8f0;
}

.failure-summary strong {
  font-size: 30px;
  line-height: 1;
}

.failure-summary span {
  color: #334155;
  font-size: 13px;
  font-weight: 600;
}

.failure-summary small {
  margin-left: auto;
  color: #64748b;
  font-size: 12px;
}

.failure-list-head {
  margin: 14px 0 6px;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
}

.failure-top-category {
  margin-top: 10px;
  color: #64748b;
  font-size: 12px;
}

.failure-list {
  display: grid;
  gap: 0;
}

.failure-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 0;
  border-bottom: 1px solid #f1f5f9;
}

.failure-row span,
.failure-row time,
.failure-empty {
  color: #64748b;
  font-size: 12px;
}

.failure-row time {
  flex-shrink: 0;
}

.failure-empty {
  padding: 16px 0;
}

.failure-link {
  display: inline-block;
  margin-top: 12px;
}

.dark .notice-item {
  border-color: #78350f;
  background: #451a03;
}

.dark .notice-item strong,
.dark .failure-row strong {
  color: #f8fafc;
}

.dark .trend-segment button {
  border-color: #475569;
  background: #1e293b;
  color: #cbd5e1;
}

.dark .trend-segment button.active {
  @apply border-primary-600 bg-primary-900/30 text-primary-300;
}

.dark .failure-summary,
.dark .failure-row {
  border-color: #334155;
}

.dark .failure-summary span {
  color: #cbd5e1;
}

@media (max-width: 900px) {
  .insight-grid {
    grid-template-columns: 1fr;
  }
}

.usage-filter {
  display: flex;
  flex: 1 1 460px;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.usage-card :deep(.card-header) {
  flex-wrap: wrap;
}

.usage-presets,
.usage-dates {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.table-scroll-hint {
  display: none;
}

.preset-btn {
  padding: 2px 8px;
  border: 1px solid #e2e4de;
  border-radius: 6px;
  background: #ffffff;
  color: #636a75;
  font-size: 11px;
  cursor: pointer;
  transition: border-color 160ms cubic-bezier(0.22, 1, 0.36, 1), color 160ms cubic-bezier(0.22, 1, 0.36, 1), background-color 160ms cubic-bezier(0.22, 1, 0.36, 1);
  white-space: nowrap;
}

.preset-btn:hover {
  @apply border-gray-400 text-gray-900;
}

.preset-btn.active {
  @apply border-gray-900 bg-gray-900 text-white;
}

.preset-btn:focus-visible,
.date-input:focus-visible {
  @apply outline-none ring-2 ring-primary-500/40;
}

.date-input {
  padding: 2px 6px;
  width: 112px;
  min-width: 0;
  border: 1px solid var(--n-border-color, #e5e7eb);
  border-radius: 4px;
  font-size: 11px;
  color: var(--n-text-color, #374151);
  background: var(--n-color, #fff);
  outline: none;
  transition: border-color 0.2s;
}

.date-input:focus {
  @apply border-primary-500;
}

.date-sep {
  color: var(--n-text-color-3, #9ca3af);
  font-size: 11px;
}

.dark .subtext,
.dark .sub-empty {
  color: #94a3b8;
}

.dark .sub-info strong {
  color: #f8fafc;
}

:deep(.amount) {
  color: #16a34a;
  font-weight: 700;
}

.sub-empty {
  margin: 0;
  color: rgba(15, 23, 42, 0.5);
  font-size: 13px;
}

.sub-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 0;
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
}

.sub-row:last-child {
  border-bottom: none;
}
.sub-row--usage { flex-direction: column; align-items: stretch; gap: 16px; padding: 18px 0; }
.sub-row--usage .sub-info { gap: 5px; }

.sub-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.subtext {
  color: rgba(15, 23, 42, 0.5);
  font-size: 12px;
}

.danger,
:deep(.danger) {
  color: #dc2626;
  font-weight: 700;
}

.checkout {
  --checkout-accent: #1677ff;
  overflow: hidden;
  border-top: 3px solid var(--checkout-accent);
  background: #f8fafc;
}

.checkout--wechat {
  --checkout-accent: #07c160;
}

.checkout-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 18px;
  border-bottom: 1px solid #e5e7eb;
  background: #fff;
  text-align: left;
}

.checkout-brand > span:nth-child(2) {
  min-width: 0;
  flex: 1;
}

.checkout-brand strong,
.checkout-brand small {
  display: block;
  letter-spacing: 0;
}

.checkout-brand strong {
  color: #111827;
  font-size: 14px;
}

.checkout-brand small {
  margin-top: 1px;
  color: #6b7280;
  font-size: 12px;
}

.checkout-summary {
  padding: 20px 18px 12px;
  text-align: center;
}

.checkout-summary span,
.checkout-summary small {
  display: block;
  color: #6b7280;
  font-size: 12px;
}

.checkout-summary strong {
  display: block;
  margin: 4px 0;
  color: #111827;
  font-size: 30px;
  line-height: 1.2;
  letter-spacing: 0;
}

.checkout-qr-stage {
  padding: 8px 18px 16px;
  text-align: center;
}

.checkout-qr-frame {
  display: flex;
  width: min(272px, 100%);
  aspect-ratio: 1;
  margin: 0 auto;
  align-items: center;
  justify-content: center;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.08);
}

.checkout-qr-frame img {
  display: block;
  width: calc(100% - 20px);
  height: calc(100% - 20px);
}

.checkout-qr-stage p {
  margin: 10px 0 0;
  color: #4b5563;
  font-size: 13px;
}

.checkout-qr-error {
  display: flex;
  max-width: 210px;
  flex-direction: column;
  gap: 8px;
  color: #6b7280;
  font-size: 12px;
}

.checkout-qr-error strong {
  color: #374151;
  font-size: 14px;
}

.checkout-qr-error a {
  color: var(--checkout-accent);
  font-weight: 600;
}

.checkout-details {
  margin: 0;
  padding: 0 18px 14px;
}

.checkout-details div {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  gap: 10px;
  padding: 6px 0;
  font-size: 12px;
}

.checkout-details dt {
  color: #9ca3af;
}

.checkout-details dd {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  color: #4b5563;
  text-align: right;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.checkout-notice {
  padding: 11px 18px;
  border-top: 1px solid #e5e7eb;
  background: #fff;
  color: #6b7280;
  font-size: 12px;
  text-align: center;
}

.dark .checkout {
  background: #0f172a;
}

.dark .checkout-brand,
.dark .checkout-notice {
  border-color: #334155;
  background: #1e293b;
}

.dark .checkout-brand strong,
.dark .checkout-summary strong {
  color: #f8fafc;
}

.dark .checkout-brand small,
.dark .checkout-summary span,
.dark .checkout-summary small,
.dark .checkout-qr-stage p,
.dark .checkout-details dd,
.dark .checkout-notice {
  color: #94a3b8;
}

@media (max-width: 920px), (min-width: 1024px) and (max-width: 1150px) {
  .overview-hero { grid-template-columns: minmax(0, 1fr); }
  .wallet-card :deep(.card-body) { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-content: center; column-gap: 20px; }
  .wallet-label, .wallet-card strong, .wallet-hint { grid-column: 1; }
  .wallet-card strong { margin-top: 5px; }
  .wallet-actions { grid-column: 2; grid-row: 1 / 4; align-self: center; margin-top: 0; padding-top: 0; }
}

@media (max-width: 900px) {
  .usage-filter { flex-basis: 100%; justify-content: flex-start; }
}

@media (max-width: 560px) {
  .overview-hero { gap: 10px; margin-bottom: 14px; }
  .wallet-card :deep(.card-body) { display: flex; padding: 19px; }
  .wallet-card strong { margin-top: 12px; font-size: 34px; }
  .wallet-actions { margin-top: auto; padding-top: 16px; align-self: flex-start; }

  .subscription-card { margin-bottom: 14px; }
  .subscription-actions { margin-left: 0; }
  .subscription-actions :deep(.btn) { min-height: 34px; }
  .records-grid { gap: 14px; }
  .usage-card :deep(.card-header) { align-items: flex-start; }
  .usage-filter { margin-left: 0; }

  .dashboard-notices,
  .insight-grid {
    margin-bottom: 14px;
  }

  .notice-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }

  .notice-item {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
  }

  .notice-item strong,
  .notice-item p {
    overflow-wrap: anywhere;
  }

  .notice-item button {
    align-self: center;
    white-space: nowrap;
  }

  .insight-grid {
    gap: 14px;
  }

  .trend-segment {
    flex: 1;
  }

  .trend-segment button {
    flex: 1;
    min-height: 34px;
    padding: 4px 8px;
  }

  .trend-footer span {
    display: none;
  }

  .failure-summary {
    flex-wrap: wrap;
    gap: 4px 8px;
  }

  .failure-summary small {
    width: 100%;
    margin-left: 0;
  }

  .failure-row > div {
    flex: 1;
    min-width: 0;
  }

  .failure-row strong,
  .failure-row span {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sub-row {
    align-items: flex-start;
    flex-direction: column;
    gap: 8px;
  }

  .sub-info {
    min-width: 0;
    max-width: 100%;
  }

  .subtext {
    overflow-wrap: anywhere;
  }

  .sub-row :deep(.badge) {
    max-width: 100%;
    white-space: normal;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .usage-filter {
    justify-content: flex-start;
    width: 100%;
  }

  .usage-presets {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    width: 100%;
  }

  .usage-dates {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    width: 100%;
  }

  .preset-btn {
    min-height: 34px;
    padding: 4px 6px;
  }

  .date-input {
    width: 100%;
    min-height: 34px;
    font-size: 12px;
  }

}

@media (max-width: 1450px) {
  .records-grid > .card:not(.records-usage) .table-scroll-hint { display: block; margin-top: 8px; color: #94a3b8; font-size: 11px; text-align: right; }
}

@media (max-width: 760px) {
  .records-usage .table-scroll-hint { display: block; margin-top: 8px; color: #94a3b8; font-size: 11px; text-align: right; }
}
</style>
