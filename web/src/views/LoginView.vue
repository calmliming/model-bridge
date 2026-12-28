<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useMessage } from '../composables/useMessage'
import { api, errMsg } from '../api/client'
import { useAuthStore } from '../stores/auth'
import TurnstileWidget from '../components/TurnstileWidget.vue'
import GoogleSignIn from '../components/GoogleSignIn.vue'
import AuthLayout from '../layouts/AuthLayout.vue'

const router = useRouter()
const route = useRoute()
function goAfterLogin(name: string) {
  const target = route.query.returnTo
  return typeof target === 'string' && target.startsWith('/') && !target.startsWith('//') && !target.includes('\\')
    ? router.push(target) : router.push({ name })
}
const message = useMessage()
const auth = useAuthStore()

const account = ref('')
const password = ref('')
const fieldErrors = ref<Record<string, string>>({})
const formError = ref('')
async function showFieldErrors(errors: Record<string, string>) {
  fieldErrors.value = errors
  await nextTick()
  document.getElementById(Object.keys(errors)[0] ?? '')?.focus()
}
const loading = ref(false)
const googleLoading = ref(false)
const googleClientId = ref<string | null>(null)
const turnstileSiteKey = ref<string | null>(null)
const turnstileToken = ref('')
const turnstileRef = ref<{ reset: () => void } | null>(null)
const captchaMissing = computed(() => !!turnstileSiteKey.value && !turnstileToken.value)

// Registration
const mode = ref<'login' | 'register' | 'verify'>('login')
const registrationEnabled = ref(false)
const regEmail = ref('')
const regPassword = ref('')
const regConfirm = ref('')
const regName = ref('')
const regCode = ref('')
watch([account, password, regEmail, regPassword, regConfirm, regCode], () => { fieldErrors.value = {}; formError.value = '' })
const verificationExpiresAt = ref(0)
const resendAfter = ref(0)
const now = ref(Date.now())
const resending = ref(false)
const resendSeconds = computed(() => Math.max(0, Math.ceil((resendAfter.value - now.value) / 1000)))
let clock: ReturnType<typeof setInterval> | undefined

onMounted(async () => {
  clock = setInterval(() => { now.value = Date.now() }, 1000)
  try {
    const { data } = await api.get('/auth/registration-status')
    registrationEnabled.value = !!data.enabled
    googleClientId.value = typeof data.googleClientId === 'string' ? data.googleClientId : null
    turnstileSiteKey.value = typeof data.turnstileSiteKey === 'string' && data.turnstileSiteKey
      ? data.turnstileSiteKey
      : null
  } catch {
    // 注册入口仅为可选展示，状态拉取失败时静默隐藏
  }
})
onUnmounted(() => clearInterval(clock))

function resetTurnstile() {
  turnstileToken.value = ''
  turnstileRef.value?.reset()
}

function googleSignedIn(session: { token: string; user: { email: string } }) {
  auth.setSession(session.token, session.user.email, 'user')
  void goAfterLogin('user-overview')
}

function setMode(next: 'login' | 'register') {
  mode.value = next
  fieldErrors.value = {}; formError.value = ''
  resetTurnstile()
}

async function login() {
  if (loading.value || googleLoading.value) return
  const accountValue = account.value.trim()
  if (!accountValue || !password.value) {
    void showFieldErrors({ ...(!accountValue ? { 'login-account': '请输入账号' } : {}), ...(!password.value ? { 'login-password': '请输入密码' } : {}) })
    return
  }
  if (captchaMissing.value) {
    message.warning('请先完成人机验证')
    return
  }
  loading.value = true
  try {
    const { data } = await api.post('/auth/login', {
      account: accountValue,
      password: password.value,
      turnstileToken: turnstileToken.value || undefined,
    })
    if (data.role === 'admin') {
      auth.setSession(data.token, data.username, 'admin')
      void goAfterLogin('overview')
    } else {
      auth.setSession(data.token, data.user.email, 'user')
      void goAfterLogin('user-overview')
    }
  } catch (e) {
    resetTurnstile()
    const error = errMsg(e, '登录失败，请稍后重试')
    formError.value = error === 'invalid account or password' ? '账号或密码不正确，请检查后重试。' : error
  } finally {
    loading.value = false
  }
}

async function register() {
  if (loading.value || googleLoading.value) return
  const email = regEmail.value.trim()
  const errors: Record<string, string> = {}
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors['register-email'] = '请输入有效邮箱'
  if (regPassword.value.length < 6 || new TextEncoder().encode(regPassword.value).length > 72) errors['register-password'] = '密码至少 6 个字符，且不超过 72 个 UTF-8 字节'
  if (regPassword.value !== regConfirm.value) errors['register-confirm'] = '两次输入的密码不一致'
  if (Object.keys(errors).length) { void showFieldErrors(errors); return }
  if (captchaMissing.value) {
    message.warning('请先完成人机验证')
    return
  }
  loading.value = true
  try {
    const { data } = await api.post('/auth/register', {
      email,
      password: regPassword.value,
      name: regName.value.trim() || undefined,
      turnstileToken: turnstileToken.value || undefined,
    })
    verificationExpiresAt.value = data.expiresAt
    resendAfter.value = data.resendAfter
    regEmail.value = data.email
    regPassword.value = ''
    regConfirm.value = ''
    regCode.value = ''
    mode.value = 'verify'
    resetTurnstile()
    message.success('验证码已发送，请查收邮件')
  } catch (e) {
    resetTurnstile()
    formError.value = errMsg(e, '注册失败，请稍后重试')
  } finally {
    loading.value = false
  }
}

async function verifyRegistration() {
  const code = regCode.value.trim()
  if (!/^\d{6}$/.test(code)) {
    void showFieldErrors({ 'register-code': '请输入 6 位数字验证码' })
    return
  }
  loading.value = true
  try {
    const { data } = await api.post('/auth/register/verify', { email: regEmail.value.trim(), code })
    auth.setSession(data.token, data.user.email, 'user')
    message.success('邮箱验证成功，注册完成')
    void goAfterLogin('user-overview')
  } catch (e) {
    formError.value = errMsg(e, '验证失败，请检查验证码后重试')
  } finally {
    loading.value = false
  }
}

async function resendRegistration() {
  if (resending.value || resendSeconds.value > 0) return
  if (captchaMissing.value) {
    message.warning('请先完成人机验证')
    return
  }
  resending.value = true
  try {
    const { data } = await api.post('/auth/register/resend', {
      email: regEmail.value.trim(),
      turnstileToken: turnstileToken.value || undefined,
    })
    verificationExpiresAt.value = data.expiresAt
    resendAfter.value = data.resendAfter
    regCode.value = ''
    message.success('新的验证码已发送')
  } catch (e) {
    message.error(errMsg(e, '重新发送失败'))
  } finally {
    resetTurnstile()
    resending.value = false
  }
}
</script>

<template>
  <AuthLayout
    :title="mode === 'login' ? '欢迎回来' : mode === 'register' ? '创建账号' : '验证邮箱'"
    :subtitle="mode === 'login' ? '使用用户名或邮箱登录 Model Bridge 控制台。' : mode === 'register' ? '填写账号信息，下一步验证邮箱。' : undefined"
  >
    <p v-if="formError" role="alert" class="mb-4 rounded-xl bg-red-50 p-3 text-sm text-red-700">{{ formError }}</p>
    <UiForm v-if="mode === 'login'" label-placement="top" novalidate @submit="login">
      <UiFormItem label="账号" for-id="login-account" :error="fieldErrors['login-account']">
        <UiInput
          id="login-account"
          name="account"
          v-model:value="account"
          placeholder="用户名或邮箱"
          autocomplete="username"
          required
        />
      </UiFormItem>
      <UiFormItem label="密码" for-id="login-password" :error="fieldErrors['login-password']">
        <UiInput
          id="login-password"
          name="password"
          v-model:value="password"
          type="password"
          show-password-on="click"
          placeholder="请输入密码"
          autocomplete="current-password"
          required
        />
      </UiFormItem>
      <TurnstileWidget
        v-if="turnstileSiteKey"
        ref="turnstileRef"
        :site-key="turnstileSiteKey"
        @update:token="turnstileToken = $event"
      />
      <UiButton type="primary" size="large" block native-type="submit" :loading="loading" :disabled="captchaMissing || googleLoading">
        登录
      </UiButton>
      <p v-if="registrationEnabled" class="form-switch">
        还没有账号？<button type="button" class="form-switch-link" @click="setMode('register')">注册账号</button>
      </p>
    </UiForm>

    <UiForm v-else-if="mode === 'register'" label-placement="top" novalidate @submit="register">
      <UiFormItem label="邮箱" for-id="register-email" :error="fieldErrors['register-email']">
        <UiInput
          id="register-email"
          name="email"
          v-model:value="regEmail"
          placeholder="请输入邮箱"
          autocomplete="email"
          required
        />
      </UiFormItem>
      <UiFormItem label="昵称（可选）" for-id="register-name">
        <UiInput
          id="register-name"
          name="name"
          v-model:value="regName"
          placeholder="如何称呼你"
          autocomplete="name"
        />
      </UiFormItem>
      <UiFormItem label="密码" for-id="register-password" :error="fieldErrors['register-password']">
        <UiInput
          id="register-password"
          name="password"
          v-model:value="regPassword"
          type="password"
          show-password-on="click"
          placeholder="至少 6 位"
          autocomplete="new-password"
          required
        />
      </UiFormItem>
      <UiFormItem label="确认密码" for-id="register-confirm" :error="fieldErrors['register-confirm']">
        <UiInput
          id="register-confirm"
          name="passwordConfirmation"
          v-model:value="regConfirm"
          type="password"
          show-password-on="click"
          placeholder="再次输入密码"
          autocomplete="new-password"
          required
        />
      </UiFormItem>
      <TurnstileWidget
        v-if="turnstileSiteKey"
        ref="turnstileRef"
        :site-key="turnstileSiteKey"
        @update:token="turnstileToken = $event"
      />
      <UiButton type="primary" size="large" block native-type="submit" :loading="loading" :disabled="captchaMissing || googleLoading">
        注册
      </UiButton>
      <p class="form-switch">
        已有账号？<button type="button" class="form-switch-link" @click="setMode('login')">返回登录</button>
      </p>
    </UiForm>
    <UiForm v-else label-placement="top" novalidate @submit="verifyRegistration">
      <p class="verification-hint">验证码已发送至 <strong>{{ regEmail }}</strong>。验证通过后才会创建账号，有效期至 {{ new Date(verificationExpiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) }}。</p>
      <UiFormItem label="6 位验证码" for-id="register-code" :error="fieldErrors['register-code']">
        <input id="register-code" v-model="regCode" class="input verification-code" name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="输入邮件中的验证码" required />
      </UiFormItem>
      <UiButton type="primary" size="large" block native-type="submit" :loading="loading">验证并完成注册</UiButton>
      <TurnstileWidget v-if="turnstileSiteKey" ref="turnstileRef" :site-key="turnstileSiteKey" @update:token="turnstileToken = $event" />
      <p class="form-switch">没有收到？<button type="button" class="form-switch-link" :disabled="resending || resendSeconds > 0" @click="resendRegistration">{{ resendSeconds > 0 ? `${resendSeconds} 秒后可重发` : '重新发送验证码' }}</button></p>
      <p class="form-switch"><button type="button" class="form-switch-link" @click="setMode('register')">修改注册信息</button><span> · </span><button type="button" class="form-switch-link" @click="setMode('login')">返回登录</button></p>
    </UiForm>
    <GoogleSignIn v-if="googleClientId && mode !== 'verify'" :client-id="googleClientId" :disabled="loading" @busy="googleLoading = $event" @success="googleSignedIn" />
    <div class="form-links">
      <RouterLink to="/">← 返回首页</RouterLink>
      <details v-if="mode === 'login'">
        <summary>无法登录？</summary>
        <p>请联系站点管理员获取邀请或申请重置密码链接。</p>
      </details>
    </div>
  </AuthLayout>
</template>

<style scoped>
.verification-hint { @apply mb-5 text-sm leading-relaxed text-gray-500; overflow-wrap: anywhere; }
.verification-hint strong { @apply text-gray-900; }
.verification-code { letter-spacing: .2em; font-variant-numeric: tabular-nums; }
.form-switch { @apply mt-4 text-center text-sm text-gray-500; }
.form-switch-link { @apply font-semibold text-primary-600 hover:underline disabled:text-gray-400; }
.form-links { @apply mt-7 grid grid-cols-2 items-start border-t border-gray-200 pt-5 text-[13px] text-gray-500; }
.form-links summary { @apply cursor-pointer list-none text-right; }
.form-links summary::-webkit-details-marker { display: none; }
.form-links summary:hover, .form-links a:hover { @apply text-gray-900; }
.form-links p { @apply mt-3 rounded-lg border border-gray-200 bg-gray-50 p-3 leading-relaxed text-gray-600; margin-left: -100%; }
</style>
