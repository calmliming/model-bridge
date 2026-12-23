<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useMessage } from '../composables/useMessage'
import { useDialog } from '../composables/useDialog'
import { api, errMsg } from '../api/client'
import { useAuthStore } from '../stores/auth'

const message = useMessage()
const dialog = useDialog()
const auth = useAuthStore()
const route = useRoute()

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const saving = ref(false)
const activeSection = ref('account')
const settingSections = [
  { id: 'account', label: '账户与访问' },
  { id: 'billing', label: '支付' },
  { id: 'scheduling', label: '账号调度' },
  { id: 'security', label: '安全状态' },
  { id: 'maintenance', label: '系统维护' },
]
watch(() => route.hash, (hash) => {
  if (hash === '#system-update') activeSection.value = 'maintenance'
  if (hash === '#online-payments') activeSection.value = 'billing'
}, { immediate: true })

const registrationEnabled = ref(false)
const emailRegistrationReady = ref(false)
const togglingRegistration = ref(false)
const onlinePaymentsEnabled = ref(false)
const settingsLoaded = ref(false)
const togglingOnlinePayments = ref(false)
const turnstileEnabled = ref(false)
const turnstileConfigured = ref(false)
const securityHeadersEnabled = ref(false)

const quotaAutopausePercent = ref(100)
const autopauseInput = ref(100)
const savingAutopause = ref(false)
const autopauseDirty = computed(() => autopauseInput.value !== quotaAutopausePercent.value)

type OpenAiSchedulingStrategy = 'weighted_lru' | 'prefer_soonest_reset'
const openaiSchedulingStrategy = ref<OpenAiSchedulingStrategy>('weighted_lru')
const savingSchedulingStrategy = ref(false)
type GroupError = { status: number; message: string }
const groupErrors = ref<Record<string, GroupError>>({})
const errorProvider = ref('openai')
const errorProviderOptions = [
  ['openai', 'OpenAI'], ['claude', 'Claude'], ['gemini', 'Gemini'], ['antigravity', 'Antigravity'],
  ['deepseek', 'DeepSeek'], ['xiaomi', '小米'], ['zhipu', '智谱'], ['qwen', '通义千问'], ['kimi', 'Kimi'],
  ['minimax', 'MiniMax'], ['grok', 'Grok'], ['sub2api', 'Sub2API'], ['grsai', '生成服务'],
].map(([value, label]) => ({ value, label }))
const groupErrorStatus = ref<number | null>(503)
const groupErrorMessage = ref('')
const savingGroupError = ref(false)
watch([errorProvider, groupErrors], () => {
  const rule = groupErrors.value[errorProvider.value]
  groupErrorStatus.value = rule?.status ?? 503
  groupErrorMessage.value = rule?.message ?? ''
})

async function saveGroupError() {
  const rules = { ...groupErrors.value }
  const status = groupErrorStatus.value
  const text = groupErrorMessage.value.trim()
  if (!text) delete rules[errorProvider.value]
  else if (status == null || !Number.isInteger(status) || status < 400 || status > 599) {
    message.warning('请输入 400 到 599 之间的整数状态码')
    return
  } else rules[errorProvider.value] = { status, message: text }
  savingGroupError.value = true
  try {
    const { data } = await api.patch('/admin/settings', { groupUnavailableResponses: rules })
    groupErrors.value = data.groupUnavailableResponses
    message.success(text ? '已保存分组提示' : '已恢复默认提示')
  } catch (e) { message.error(errMsg(e, '保存失败')) }
  finally { savingGroupError.value = false }
}
const schedulingStrategyOptions = [
  { label: '权重 + 最近最少使用（默认）', value: 'weighted_lru' },
  { label: '优先最快重置', value: 'prefer_soonest_reset' },
]

type UpdateTaskStatus = 'idle' | 'checking' | 'updating' | 'succeeded' | 'failed'
type TagType = 'default' | 'info' | 'success' | 'warning' | 'error' | 'primary'

interface UpdateCheck {
  currentCommit: string | null
  latestCommit: string | null
  currentVersion: string | null
  latestVersion: string | null
  hasUpdate: boolean
  requiresRebuild?: boolean
  branch: string
  remote: string
  dirty: boolean
  checkedAt: number
  updaterAvailable: boolean
  warning?: string
}

interface UpdateTask {
  operationId: string | null
  status: UpdateTaskStatus
  startedAt: number | null
  finishedAt: number | null
  logTail: string
  message?: string | null
  error?: string | null
  currentCommit?: string | null
  latestCommit?: string | null
  currentVersion?: string | null
  latestVersion?: string | null
  updaterAvailable?: boolean
  warning?: string
}

const updateCheck = ref<UpdateCheck | null>(null)
const checkingUpdates = ref(false)
const startingUpdate = ref(false)
const healthChecking = ref(false)
const updateTask = ref<UpdateTask>({
  operationId: null,
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  logTail: '',
})

let statusTimer: number | undefined
let statusInitialized = false

const updateBusy = computed(() => updateTask.value.status === 'checking' || updateTask.value.status === 'updating')

const versionState = computed<{ label: string; type: TagType }>(() => {
  const check = updateCheck.value
  if (!check) return { label: '未检查', type: 'default' }
  if (check.warning || check.updaterAvailable === false) return { label: '更新服务不可用', type: 'error' }
  if (check.dirty) return { label: '工作区有改动', type: 'warning' }
  if (check.requiresRebuild) return { label: '待重建服务', type: 'warning' }
  if (check.hasUpdate) return { label: '有新版本', type: 'warning' }
  return { label: '已是最新', type: 'success' }
})

const taskState = computed<{ label: string; type: TagType }>(() => {
  switch (updateTask.value.status) {
    case 'checking':
      return { label: '检查中', type: 'info' }
    case 'updating':
      return { label: '更新中', type: 'warning' }
    case 'succeeded':
      return { label: '已完成', type: 'success' }
    case 'failed':
      return { label: '失败', type: 'error' }
    default:
      return { label: '空闲', type: 'default' }
  }
})

const updateActionDisabled = computed(() => {
  const check = updateCheck.value
  return (
    !check ||
    check.updaterAvailable === false ||
    check.dirty ||
    !check.hasUpdate ||
    updateBusy.value ||
    checkingUpdates.value
  )
})

onMounted(() => {
  void loadSettings()
  void refreshUpdateInfo()
  void loadUpdateStatus(false)
})

onUnmounted(() => {
  stopStatusPolling()
})

async function loadSettings() {
  try {
    const { data } = await api.get('/admin/settings')
    groupErrors.value = data.groupUnavailableResponses ?? {}
    registrationEnabled.value = !!data.registrationEnabled
    emailRegistrationReady.value = !!data.emailRegistrationReady
    onlinePaymentsEnabled.value = data.onlinePaymentsEnabled !== false
    settingsLoaded.value = true
    turnstileEnabled.value = !!data.turnstileEnabled
    turnstileConfigured.value = !!data.turnstileConfigured
    securityHeadersEnabled.value = !!data.securityHeadersEnabled
    if (typeof data.quotaAutopausePercent === 'number') {
      quotaAutopausePercent.value = data.quotaAutopausePercent
      autopauseInput.value = data.quotaAutopausePercent
    }
    if (data.openaiSchedulingStrategy === 'weighted_lru' || data.openaiSchedulingStrategy === 'prefer_soonest_reset') {
      openaiSchedulingStrategy.value = data.openaiSchedulingStrategy
    }
  } catch (e) {
    message.error(errMsg(e, '加载设置失败'))
  }
}

async function saveAutopause() {
  const value = Math.max(1, Math.min(100, Math.trunc(autopauseInput.value)))
  savingAutopause.value = true
  try {
    const { data } = await api.patch('/admin/settings', { quotaAutopausePercent: value })
    quotaAutopausePercent.value = data.quotaAutopausePercent
    autopauseInput.value = data.quotaAutopausePercent
    message.success('已更新自动停调阈值')
  } catch (e) {
    message.error(errMsg(e, '保存失败'))
  } finally {
    savingAutopause.value = false
  }
}

async function saveSchedulingStrategy(value: OpenAiSchedulingStrategy) {
  const previous = openaiSchedulingStrategy.value
  openaiSchedulingStrategy.value = value
  savingSchedulingStrategy.value = true
  try {
    const { data } = await api.patch('/admin/settings', { openaiSchedulingStrategy: value })
    if (data.openaiSchedulingStrategy) openaiSchedulingStrategy.value = data.openaiSchedulingStrategy
    message.success('已更新 OpenAI 调度策略')
  } catch (e) {
    openaiSchedulingStrategy.value = previous
    message.error(errMsg(e, '保存失败'))
  } finally {
    savingSchedulingStrategy.value = false
  }
}

async function toggleRegistration(value: boolean) {
  togglingRegistration.value = true
  try {
    const { data } = await api.patch('/admin/settings', { registrationEnabled: value })
    registrationEnabled.value = !!data.registrationEnabled
    emailRegistrationReady.value = !!data.emailRegistrationReady
    turnstileEnabled.value = !!data.turnstileEnabled
    turnstileConfigured.value = !!data.turnstileConfigured
    securityHeadersEnabled.value = !!data.securityHeadersEnabled
    message.success(value ? emailRegistrationReady.value ? '已开放邮箱验证注册' : '注册开关已打开，配置发件邮箱后才会显示注册入口' : '已关闭注册')
  } catch (e) {
    registrationEnabled.value = !value
    message.error(errMsg(e, '操作失败'))
  } finally {
    togglingRegistration.value = false
  }
}

async function toggleOnlinePayments(value: boolean) {
  if (!settingsLoaded.value || togglingOnlinePayments.value) return
  togglingOnlinePayments.value = true
  try {
    const { data } = await api.patch('/admin/settings', { onlinePaymentsEnabled: value })
    onlinePaymentsEnabled.value = !!data.onlinePaymentsEnabled
    message.success(onlinePaymentsEnabled.value ? '已开启在线支付' : '已关闭在线支付')
  } catch (e) {
    message.error(errMsg(e, '支付开关保存失败'))
  } finally {
    togglingOnlinePayments.value = false
  }
}

async function changePassword() {
  if (!currentPassword.value || !newPassword.value) {
    message.warning('请填写完整')
    return
  }
  const passwordBytes = new TextEncoder().encode(newPassword.value).length
  if (passwordBytes < 8 || passwordBytes > 72 || !newPassword.value.trim()) {
    message.warning('新密码必须为 8–72 个 UTF-8 字节，且不能全为空白')
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    message.warning('两次输入的新密码不一致')
    return
  }
  saving.value = true
  try {
    await api.post('/admin/change-password', {
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    })
    message.success('密码已更新')
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
  } catch (e) {
    message.error(errMsg(e, '修改失败'))
  } finally {
    saving.value = false
  }
}

function formatTime(value?: number | null): string {
  return value ? new Date(value).toLocaleString() : '-'
}

function formatVersion(version?: string | null): string {
  if (!version) return '-'
  return version.startsWith('v') ? version : `v${version}`
}

function stopStatusPolling() {
  if (statusTimer !== undefined) {
    window.clearInterval(statusTimer)
    statusTimer = undefined
  }
}

function ensureStatusPolling() {
  if (statusTimer !== undefined) return
  statusTimer = window.setInterval(() => {
    void loadUpdateStatus(true)
  }, 2500)
}

function applyUpdateTask(next: UpdateTask) {
  const previous = updateTask.value
  updateTask.value = {
    operationId: next.operationId ?? null,
    status: next.status ?? 'idle',
    startedAt: next.startedAt ?? null,
    finishedAt: next.finishedAt ?? null,
    logTail: next.logTail ?? '',
    message: next.message ?? null,
    error: next.error ?? null,
    currentCommit: next.currentCommit ?? null,
    latestCommit: next.latestCommit ?? null,
    currentVersion: next.currentVersion ?? null,
    latestVersion: next.latestVersion ?? null,
    updaterAvailable: next.updaterAvailable,
    warning: next.warning,
  }

  if (updateBusy.value) {
    ensureStatusPolling()
  } else {
    stopStatusPolling()
  }

  const shouldNotify = statusInitialized && !!updateTask.value.operationId
  statusInitialized = true

  if (shouldNotify && previous.status !== 'succeeded' && updateTask.value.status === 'succeeded') {
    message.success('系统更新完成，正在确认服务状态')
    void waitForHealth()
    void refreshUpdateInfo()
  }
  if (shouldNotify && previous.status !== 'failed' && updateTask.value.status === 'failed') {
    message.error(updateTask.value.error || '系统更新失败')
  }
}

async function refreshUpdateInfo(showToast = false) {
  checkingUpdates.value = true
  try {
    const { data } = await api.get('/admin/system/check-updates')
    updateCheck.value = data
    if (showToast) message.success('版本信息已刷新')
  } catch (e) {
    message.error(errMsg(e, '检查版本失败'))
  } finally {
    checkingUpdates.value = false
  }
}

async function loadUpdateStatus(silent = true) {
  try {
    const { data } = await api.get('/admin/system/update-status')
    applyUpdateTask(data)
  } catch (e) {
    if (!silent) message.error(errMsg(e, '加载更新状态失败'))
  }
}

async function waitForHealth() {
  if (healthChecking.value) return
  healthChecking.value = true
  const deadline = Date.now() + 60000
  try {
    while (Date.now() < deadline) {
      try {
        const res = await fetch('/health', { cache: 'no-store' })
        if (res.ok) {
          message.success('服务已恢复，可以刷新页面')
          return
        }
      } catch {
        // Service may be restarting.
      }
      await new Promise((resolve) => window.setTimeout(resolve, 2000))
    }
    message.warning('更新已完成，服务恢复状态请稍后刷新确认')
  } finally {
    healthChecking.value = false
  }
}

async function startUpdate() {
  startingUpdate.value = true
  try {
    const { data } = await api.post('/admin/system/update')
    applyUpdateTask(data)
    message.success('更新任务已启动')
  } catch (e) {
    message.error(errMsg(e, '启动更新失败'))
  } finally {
    startingUpdate.value = false
  }
}

function confirmSystemUpdate() {
  const check = updateCheck.value
  if (!check?.hasUpdate || updateActionDisabled.value) return
  dialog.warning({
    title: '确认系统更新',
    content: `将从 ${check.remote}/${check.branch} 拉取最新代码，并重建重启 model-bridge 服务。`,
    positiveText: '立即更新',
    negativeText: '取消',
    onPositiveClick: startUpdate,
  })
}
</script>

<template>
  <div class="settings-page">
    <nav class="settings-nav" aria-label="设置分类">
      <button v-for="section in settingSections" :key="section.id" type="button" :aria-current="activeSection === section.id ? 'page' : undefined"
        :class="activeSection === section.id && 'is-active'" @click="activeSection = section.id">{{ section.label }}</button>
      <router-link to="/management" class="policy-link" title="管理受限 API Key、MCP、邮箱黑名单和生图策略">
        管理访问与策略 <span aria-hidden="true">→</span>
      </router-link>
    </nav>
    <div class="grid min-w-0 grid-cols-1 gap-5">
    <UiCard v-show="activeSection === 'maintenance'" id="system-update" class="scroll-mt-6" title="系统更新">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <strong class="text-gray-900 dark:text-white">系统版本</strong>
          <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
            Docker Compose 部署可在这里检查并升级到远端 main。
          </p>
        </div>
        <UiTag :type="versionState.type">{{ versionState.label }}</UiTag>
      </div>

      <div class="update-version-grid mt-4">
        <div class="update-version-item">
          <span>当前版本</span>
          <strong>{{ formatVersion(updateCheck?.currentVersion) }}</strong>
          <small>{{ updateCheck?.currentCommit || '-' }}</small>
        </div>
        <div class="update-version-item">
          <span>最新版本</span>
          <strong>{{ formatVersion(updateCheck?.latestVersion) }}</strong>
          <small>{{ updateCheck?.latestCommit || '-' }}</small>
        </div>
        <div class="update-version-item">
          <span>远端分支</span>
          <strong>{{ updateCheck ? `${updateCheck.remote}/${updateCheck.branch}` : '-' }}</strong>
          <small>发布源</small>
        </div>
        <div class="update-version-item">
          <span>检查时间</span>
          <strong>{{ formatTime(updateCheck?.checkedAt) }}</strong>
          <small>按提交判断更新</small>
        </div>
      </div>

      <UiAlert v-if="updateCheck?.warning" class="mt-4" type="error">
        {{ updateCheck.warning }}
      </UiAlert>
      <UiAlert v-else-if="updateCheck?.dirty" class="mt-4" type="warning">
        生产目录存在 tracked 改动，已阻止自动更新。
      </UiAlert>
      <UiAlert v-else-if="updateCheck?.requiresRebuild" class="mt-4" type="warning">
        源码已是最新，运行服务仍是旧版本，请点击“立即更新”重建服务。
      </UiAlert>

      <div class="mt-4 flex flex-wrap justify-end gap-3">
        <UiButton secondary :loading="checkingUpdates" @click="refreshUpdateInfo(true)">刷新</UiButton>
        <UiButton
          type="primary"
          :loading="startingUpdate || updateBusy"
          :disabled="updateActionDisabled"
          @click="confirmSystemUpdate"
        >
          立即更新
        </UiButton>
      </div>

      <div v-if="updateTask.operationId || updateTask.status !== 'idle'" class="update-task mt-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <strong class="text-gray-900 dark:text-white">更新任务</strong>
            <p class="mt-1 text-xs text-gray-500 dark:text-dark-400">
              {{ updateTask.operationId || '-' }}
            </p>
          </div>
          <UiTag :type="taskState.type">{{ taskState.label }}</UiTag>
        </div>
        <div class="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <span class="text-gray-500 dark:text-dark-400">开始时间</span>
            <p class="mt-1 text-gray-900 dark:text-white">{{ formatTime(updateTask.startedAt) }}</p>
          </div>
          <div>
            <span class="text-gray-500 dark:text-dark-400">结束时间</span>
            <p class="mt-1 text-gray-900 dark:text-white">{{ formatTime(updateTask.finishedAt) }}</p>
          </div>
        </div>
        <UiAlert v-if="updateTask.error" class="mt-3" type="error">{{ updateTask.error }}</UiAlert>
        <pre v-if="updateTask.logTail" class="system-update-log mt-3">{{ updateTask.logTail }}</pre>
      </div>
    </UiCard>

    <UiCard v-show="activeSection === 'account'" title="管理员账户">
      <UiForm label-placement="top" class="password-form" @submit="changePassword">
        <UiFormItem label="当前用户">
          <UiInput :value="auth.username ?? ''" readonly />
        </UiFormItem>
        <UiFormItem label="当前密码">
          <UiInput v-model:value="currentPassword" type="password" autocomplete="current-password" />
        </UiFormItem>
        <UiFormItem label="新密码">
          <UiInput v-model:value="newPassword" type="password" autocomplete="new-password" />
        </UiFormItem>
        <UiFormItem label="确认新密码">
          <UiInput
            v-model:value="confirmPassword"
            type="password"
            autocomplete="new-password"
          />
        </UiFormItem>
        <UiButton type="primary" native-type="submit" :loading="saving">更新密码</UiButton>
      </UiForm>
    </UiCard>

    <UiCard v-show="activeSection === 'account'" title="用户注册">
      <div class="flex items-center justify-between gap-5">
        <div>
          <strong class="text-gray-900 dark:text-white">开放用户自助注册</strong>
          <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
            切换后立即保存。关闭后，登录页不显示注册入口，仅管理员邀请可创建用户。
          </p>
          <p v-if="!emailRegistrationReady" class="mt-1.5 text-[13px] text-amber-700 dark:text-amber-300">
            邮箱注册尚未就绪：请验证 Resend 发件域名，并配置 RESEND_API_KEY、RESEND_FROM_EMAIL 后重启服务。
          </p>
        </div>
        <UiSwitch
          :value="registrationEnabled"
          :disabled="togglingRegistration"
          aria-label="开放用户自助注册"
          @update:value="toggleRegistration"
        />
      </div>
    </UiCard>

    <UiCard v-show="activeSection === 'billing'" id="online-payments" class="scroll-mt-6" title="支付设置">
      <div class="flex items-center justify-between gap-5">
        <div>
          <strong class="text-gray-900 dark:text-white">允许在线支付</strong>
          <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
            控制支付宝、微信的新充值订单，切换后立即生效。
            关闭后，已有订单仍可查询和到账，线下转账和兑换码仍可使用。
          </p>
          <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
            开启后仅显示已配置的支付渠道。
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-3">
          <span class="text-sm text-gray-500 dark:text-dark-400">
            {{ settingsLoaded ? (onlinePaymentsEnabled ? '已开启' : '已关闭') : '加载中' }}
          </span>
          <UiSwitch
            :value="onlinePaymentsEnabled"
            :disabled="!settingsLoaded || togglingOnlinePayments"
            aria-label="在线支付开关"
            @update:value="toggleOnlinePayments"
          />
        </div>
      </div>
    </UiCard>

    <UiCard v-show="activeSection === 'scheduling'" title="账号配额自动停调">
      <div class="setting-control">
        <div class="min-w-0 flex-1">
          <strong class="text-gray-900 dark:text-white">用量阈值</strong>
          <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
            账号 5 小时 / 7 天用量达到该百分比时，自动暂停调度直到对应窗口重置。
            设为 100 表示仅在上游判定超额时停调；调低可在账号快用尽前提前切走流量。
            单个账号可在「账号」页单独覆盖或关闭。修改后点击保存生效。
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <UiInputNumber
            v-model:value="autopauseInput"
            :min="1"
            :max="100"
            :step="5"
            style="width: 120px"
          />
          <span class="text-sm text-gray-500 dark:text-dark-400">%</span>
          <UiButton
            type="primary"
            :loading="savingAutopause"
            :disabled="!autopauseDirty"
            @click="saveAutopause"
          >
            保存
          </UiButton>
        </div>
      </div>
    </UiCard>

    <UiCard v-show="activeSection === 'scheduling'" title="OpenAI 调度策略">
      <div class="setting-control">
        <div class="min-w-0 flex-1">
          <strong class="text-gray-900 dark:text-white">账号选择方式</strong>
          <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
            仅影响 OpenAI 账号的非粘性回退调度，其它服务商不受影响。粘性会话始终优先以保持对话缓存。
            「优先最快重置」会先选择配额窗口最快重置的可用账号，让接近用尽的账号先消耗、其余账号留作储备。选择后立即保存。
          </p>
        </div>
        <div class="flex items-center gap-2">
          <UiSelect
            :value="openaiSchedulingStrategy"
            :options="schedulingStrategyOptions"
            :loading="savingSchedulingStrategy"
            :disabled="savingSchedulingStrategy"
            class="w-full sm:w-72"
            aria-label="OpenAI 账号选择方式"
            @update:value="saveSchedulingStrategy"
          />
        </div>
      </div>
    </UiCard>

    <UiCard v-show="activeSection === 'scheduling'" title="分组无可用账号时的提示">
      <p class="mb-4 text-[13px] text-gray-500 dark:text-dark-400">
        仅影响绑定账号分组的 Key。按服务商设置返回给客户端的状态码和提示，日志仍记录原始原因。清空提示并保存可恢复默认的 503 响应。
      </p>
      <div class="flex flex-wrap items-end gap-3">
        <label class="grid gap-1 text-sm">服务商
          <UiSelect v-model:value="errorProvider" :options="errorProviderOptions" :disabled="savingGroupError" class="w-44" aria-label="分组提示服务商" />
        </label>
        <label class="grid gap-1 text-sm">HTTP 状态码
          <UiInputNumber v-model:value="groupErrorStatus" :min="400" :max="599" :disabled="savingGroupError" class="w-28" aria-label="HTTP 状态码" />
        </label>
        <label class="grid min-w-48 flex-1 gap-1 text-sm">客户端提示
          <UiInput v-model:value="groupErrorMessage" :maxlength="300" :disabled="savingGroupError" placeholder="留空使用默认提示" />
        </label>
        <UiButton type="primary" :disabled="!settingsLoaded" :loading="savingGroupError" @click="saveGroupError">保存</UiButton>
      </div>
    </UiCard>

    <UiCard v-show="activeSection === 'security'" title="安全加固">
      <div class="space-y-4">
        <div class="flex items-center justify-between gap-5">
          <div>
            <strong class="text-gray-900 dark:text-white">Turnstile 人机验证</strong>
            <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
              配置站点密钥和服务端密钥后，登录与注册入口会强制校验。
            </p>
          </div>
          <UiTag :type="turnstileEnabled ? 'success' : (turnstileConfigured ? 'warning' : 'default')">
            {{ turnstileEnabled ? '已启用' : (turnstileConfigured ? '配置不完整' : '未配置') }}
          </UiTag>
        </div>
        <div class="flex items-center justify-between gap-5">
          <div>
            <strong class="text-gray-900 dark:text-white">CSP / 安全响应头</strong>
            <p class="mt-1.5 text-[13px] text-gray-500 dark:text-dark-400">
              默认发送 CSP、frame 防护、nosniff、referrer 与权限策略响应头。
            </p>
          </div>
          <UiTag :type="securityHeadersEnabled ? 'success' : 'warning'">
            {{ securityHeadersEnabled ? '已启用' : '已关闭' }}
          </UiTag>
        </div>
      </div>
    </UiCard>
    </div>
  </div>
</template>

<style scoped>
.settings-page { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; max-width: 1100px; margin: 0 auto; }
.settings-nav { @apply flex flex-wrap content-start gap-1 rounded-2xl border border-gray-200 bg-white p-2 shadow-card dark:border-dark-700 dark:bg-dark-900; }
.policy-link { @apply flex items-center justify-between gap-1 rounded-lg px-3 py-2 text-sm text-primary-600 hover:bg-primary-50 xl:mt-2 xl:border-t xl:border-gray-100 xl:pt-3; }
@media (min-width: 768px) {
  .password-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; justify-items: start; }
  .password-form > * { margin: 0 !important; min-width: 0; }
  .password-form > div { width: 100%; }
}
.settings-nav button { @apply rounded-lg px-3 py-2 text-left text-sm font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-dark-800; }
.settings-nav button.is-active { @apply bg-primary-50 text-primary-700 dark:bg-primary-900/20 dark:text-primary-300; }
.settings-nav button:focus-visible { @apply outline-none ring-2 ring-primary-500; }
.setting-control { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; }
.settings-page :deep(.card) { min-width: 0; }
@media (min-width: 1280px) { .settings-page { grid-template-columns: 186px minmax(0, 1fr); } .settings-nav { flex-direction: column; position: sticky; top: 0; align-self: start; } }
.update-version-grid {
  display: grid;
  grid-template-columns: repeat(1, minmax(0, 1fr));
  gap: 12px;
}

@media (min-width: 640px) {
  .update-version-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (min-width: 960px) {
  .update-version-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

.update-version-item {
  min-width: 0;
  border-radius: 12px;
  border: 1px solid rgb(229 231 235);
  padding: 12px;
}

.dark .update-version-item {
  border-color: rgb(55 65 81);
}

.update-version-item span {
  display: block;
  color: rgb(107 114 128);
  font-size: 12px;
}

.update-version-item strong {
  display: block;
  margin-top: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: rgb(17 24 39);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 13px;
}

.update-version-item small {
  display: block;
  margin-top: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: rgb(107 114 128);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 11px;
}

.dark .update-version-item strong {
  color: white;
}

.dark .update-version-item small {
  color: rgb(156 163 175);
}

.update-task {
  border-top: 1px solid rgb(243 244 246);
  padding-top: 16px;
}

.dark .update-task {
  border-color: rgb(55 65 81);
}

.system-update-log {
  max-height: 240px;
  overflow: auto;
  border-radius: 12px;
  background: rgb(17 24 39);
  padding: 12px;
  color: rgb(243 244 246);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
