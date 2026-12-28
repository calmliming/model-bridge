<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { api, errMsg } from '../api/client'
import { useAuthStore } from '../stores/auth'
import AuthLayout from '../layouts/AuthLayout.vue'
import { formatTime } from '../utils'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()

const token = computed(() => String(route.query.token ?? ''))
const name = ref('')
const password = ref('')
const loading = ref(false)
const verifying = ref(false)
const invite = ref<{ email: string; name: string; expiresAt: number } | null>(null)
const inviteError = ref('')
const passwordError = ref('')
let version = 0

async function loadInvite() {
  const current = ++version
  invite.value = null; password.value = ''; passwordError.value = ''; inviteError.value = ''; verifying.value = false
  if (!token.value) { inviteError.value = '邀请链接不完整，请联系邀请人重新发送。'; return }
  verifying.value = true
  try {
    const { data } = await api.post('/users/invites/preview', { token: token.value })
    if (current !== version) return
    invite.value = data; name.value = data.name || ''
  } catch (error) {
    if (current === version) inviteError.value = errMsg(error, '暂时无法验证邀请，请稍后重试。')
  } finally { if (current === version) verifying.value = false }
}
watch(token, loadInvite, { immediate: true })

async function accept() {
  if (!invite.value || loading.value) return
  if (password.value.length < 6 || new TextEncoder().encode(password.value).length > 72) {
    passwordError.value = '密码至少 6 个字符，且不超过 72 个 UTF-8 字节'
    await nextTick(); document.getElementById('invite-password')?.focus()
    return
  }
  loading.value = true
  try {
    const { data } = await api.post('/users/invites/accept', {
      token: token.value,
      name: name.value.trim() || undefined,
      password: password.value,
    })
    auth.setSession(data.token, data.user.email, 'user')
    void router.push({ name: 'user-overview' })
  } catch (e) {
    const error = errMsg(e, '接受邀请失败，请刷新链接状态后重试')
    if (['invalid invite token', 'invite already used', 'invite expired', 'user is disabled'].includes(error)) {
      invite.value = null; inviteError.value = '邀请已失效，请联系邀请人重新发送。'
    } else passwordError.value = error
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <AuthLayout title="接受邀请">
    <p v-if="verifying" role="status" class="py-6 text-center text-sm text-gray-500">正在验证邀请…</p>
    <div v-else-if="inviteError" class="space-y-4">
      <UiAlert type="error">{{ inviteError }}</UiAlert>
      <div class="flex flex-wrap gap-3">
        <RouterLink to="/login" class="btn btn-primary">返回登录</RouterLink>
        <UiButton v-if="token" @click="loadInvite">重新验证</UiButton>
      </div>
    </div>
    <template v-else-if="invite">
      <div class="mb-5 rounded-xl border border-gray-200 bg-gray-50 p-3.5 text-sm text-gray-800 dark:border-dark-700 dark:bg-dark-800 dark:text-gray-200"><p class="break-all">受邀邮箱：<strong class="text-gray-900 dark:text-white">{{ invite.email }}</strong></p><p class="mt-1 text-xs text-gray-500">有效至 {{ formatTime(invite.expiresAt) }}</p></div>
      <UiForm label-placement="top" novalidate @submit="accept">
        <UiFormItem label="名称">
          <UiInput v-model:value="name" placeholder="可稍后修改" />
        </UiFormItem>
        <UiFormItem label="设置密码" for-id="invite-password" :error="passwordError">
          <UiInput
            v-model:value="password"
            type="password"
            show-password-on="click"
            placeholder="至少 6 位"
            autocomplete="new-password"
            @update:value="passwordError = ''"
          />
        </UiFormItem>
        <UiButton type="primary" block native-type="submit" :loading="loading">设置密码并进入</UiButton>
      </UiForm>
      <RouterLink to="/login" class="mt-5 block text-center text-sm text-primary-700 hover:underline">已有账号？返回登录</RouterLink>
    </template>
  </AuthLayout>
</template>
