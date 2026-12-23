<script setup lang="ts">
import { onMounted } from 'vue'
import { RouterLink } from 'vue-router'
import BrandLogo from '../components/BrandLogo.vue'
import GatewayArt from '../components/GatewayArt.vue'

defineProps<{ title: string; subtitle?: string }>()
onMounted(() => window.scrollTo({ top: 0, behavior: 'instant' }))
</script>

<template>
  <div class="auth-layout">
    <header>
      <RouterLink to="/" class="brand" aria-label="返回 Model Bridge 首页"><BrandLogo :size="40" />Model Bridge</RouterLink>
      <RouterLink to="/docs/api" class="docs">
        API 文档
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 18 18 6M6 6h12v12"/></svg>
      </RouterLink>
    </header>
    <aside>
      <div>
        <h2>一个 API，连接<span>主流大模型</span></h2>
        <p>在 Model Bridge 集中管理密钥、用量和费用。</p>
        <GatewayArt />
      </div>
    </aside>
    <main>
      <div class="form-shell">
        <h1>{{ title }}</h1>
        <p v-if="subtitle" class="subtitle">{{ subtitle }}</p>
        <div class="form-content"><slot /></div>
      </div>
    </main>
  </div>
</template>

<style scoped>
.auth-layout {
  min-height: 100vh; min-height: 100dvh; position: relative; display: grid; grid-template-columns: 52% 48%;
  background: white;
}
header, header a { display: flex; align-items: center; }
header {
  position: absolute; inset: 0 0 auto; z-index: 1; justify-content: space-between;
  padding: 24px clamp(28px, 4vw, 72px);
}
.brand { gap: 8px; font-size: 21px; letter-spacing: -.045em; font-weight: 750; }
.docs { @apply gap-1 text-sm font-medium text-gray-600 hover:text-primary-600; }
aside {
  display: grid; place-items: center; text-align: center; padding: 108px 0 48px; overflow: hidden;
  border-right: 1px solid #e4ecfa;
  background: radial-gradient(ellipse at 58% 60%, #d9e7ff, transparent 66%), linear-gradient(135deg, #f8fbff, #edf4ff);
}
aside > div { width: min(86%, 670px); }
aside h2 { font-weight: 750; font-size: clamp(26px, 2.55vw, 42px); letter-spacing: -.04em; }
aside h2 span { @apply text-primary-600; }
aside p { @apply mt-3 text-base text-gray-500; }
aside svg { margin-top: 24px; }
main { display: grid; place-items: center; padding: 100px 40px 54px; }
.form-shell { width: min(100%, 378px); min-width: 0; }
h1 { font-size: 32px; font-weight: 720; letter-spacing: -.03em; }
.subtitle { @apply mt-2 text-sm leading-6 text-gray-500; }
.form-content { margin-top: 30px; }
.form-content :deep(.field-label) { @apply mb-2 text-sm font-medium text-gray-800; }
.form-content :deep(.input) { min-height: 46px; font-size: 15px; }
.form-content :deep(.btn-block) { min-height: 46px; margin-top: 24px; }
.form-content :deep(.turnstile-box) { overflow-x: auto; }
@media (max-width: 960px) {
  .auth-layout { grid-template-columns: minmax(0, 1fr); }
  aside { display: none; }
  header { padding: 18px 24px; }
  .brand { font-size: 18px; gap: 6px; }
  .brand :deep(img) { max-width: 34px; }
  main { padding: 114px 24px 44px; align-items: start; }
  .form-shell { margin-top: min(8vh, 70px); }
  h1 { font-size: 28px; }
  .form-content :deep(input) { font-size: 16px; }
}
@media (max-width: 370px) {
  main { padding: 92px 16px 30px; }
  header { padding: 16px; }
  .form-shell { margin-top: 0; }
}
</style>
