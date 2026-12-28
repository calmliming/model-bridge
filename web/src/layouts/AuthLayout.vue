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
    <aside class="auth-monolith">
      <div class="monolith-grid" aria-hidden="true" />
      <div class="monolith-top">
        <RouterLink to="/" class="brand brand--dark" aria-label="返回 Model Bridge 首页">
          <BrandLogo :size="34" />
          <span>Model Bridge</span>
        </RouterLink>
      </div>
      <div class="monolith-body">
        <h2>一个接口，桥接所有前沿模型</h2>
        <p>集中管理上游账号池、API 密钥权限与逐条调用账本。</p>
        <div class="monolith-art">
          <GatewayArt theme="dark" />
        </div>
      </div>
      <div class="monolith-foot">
        <span>OpenAI · Claude · Gemini · DeepSeek · Qwen · Kimi</span>
      </div>
    </aside>

    <div class="auth-sheet">
      <header class="sheet-header">
        <RouterLink to="/" class="brand brand--mobile" aria-label="返回 Model Bridge 首页">
          <BrandLogo :size="32" />
          <span>Model Bridge</span>
        </RouterLink>
        <RouterLink to="/docs/api" class="docs-link">
          API 文档
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M6 18 18 6M7 6h11v11" />
          </svg>
        </RouterLink>
      </header>
      <main>
        <div class="form-shell">
          <h1>{{ title }}</h1>
          <p v-if="subtitle" class="subtitle">{{ subtitle }}</p>
          <div class="form-content"><slot /></div>
        </div>
      </main>
    </div>
  </div>
</template>

<style scoped>
.auth-layout {
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
  background: #ffffff;
}

.auth-monolith {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 30px clamp(28px, 4vw, 56px);
  overflow: hidden;
  background: #111318;
  color: #f7f7f5;
  border-right: 1px solid #232833;
}

.monolith-grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(to right, rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(255, 255, 255, 0.035) 1px, transparent 1px);
  background-size: 40px 40px;
  mask-image: radial-gradient(ellipse 80% 70% at 50% 45%, #000 35%, transparent 100%);
}

.monolith-top,
.monolith-body,
.monolith-foot {
  position: relative;
  z-index: 1;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 19px;
  font-weight: 800;
  letter-spacing: -0.04em;
  white-space: nowrap;
}

.brand--dark {
  color: #ffffff;
}

.brand--mobile {
  display: none;
  color: #111318;
}

.monolith-body {
  width: min(100%, 640px);
  margin-inline: auto;
  padding-block: 28px;
}

.monolith-body h2 {
  font-size: clamp(1.75rem, 2.5vw, 2.5rem);
  font-weight: 750;
  line-height: 1.16;
  letter-spacing: -0.035em;
  color: #ffffff;
  text-wrap: balance;
}

.monolith-body p {
  margin-top: 12px;
  font-size: 15px;
  line-height: 1.7;
  color: #9ba1ad;
}

.monolith-art {
  margin-top: 28px;
  padding: 14px;
  border: 1px solid #242934;
  border-radius: 14px;
  background: rgba(24, 27, 34, 0.72);
}

.monolith-foot {
  font-size: 13px;
  color: #7c8391;
  letter-spacing: 0.01em;
}

.auth-sheet {
  display: flex;
  flex-direction: column;
  background: #ffffff;
}

.sheet-header {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 26px clamp(24px, 4vw, 48px) 0;
}

.docs-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 500;
  color: #49505b;
  transition:
    color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.docs-link:hover {
  color: #111318;
  background: #f7f7f5;
}

main {
  flex: 1;
  display: grid;
  place-items: center;
  padding: 36px 36px 56px;
}

.form-shell {
  width: min(100%, 384px);
  min-width: 0;
}

h1 {
  font-size: 30px;
  font-weight: 750;
  letter-spacing: -0.035em;
  color: #111318;
}

.subtitle {
  margin-top: 8px;
  font-size: 14px;
  line-height: 1.65;
  color: #636a75;
}

.form-content {
  margin-top: 28px;
}

.form-content :deep(.field-label) {
  @apply mb-2 text-[13px] font-semibold text-gray-800;
}

.form-content :deep(.input) {
  min-height: 44px;
  font-size: 14px;
}

.form-content :deep(.btn-block) {
  min-height: 44px;
  margin-top: 22px;
}

.form-content :deep(.turnstile-box) {
  overflow-x: auto;
}

@media (max-width: 960px) {
  .auth-layout {
    grid-template-columns: minmax(0, 1fr);
    background: #f7f7f5;
  }
  .auth-monolith {
    display: none;
  }
  .auth-sheet {
    background: #f7f7f5;
  }
  .sheet-header {
    justify-content: space-between;
    padding: 18px 20px;
    border-bottom: 1px solid #e2e4de;
    background: #ffffff;
  }
  .brand--mobile {
    display: inline-flex;
    font-size: 17px;
  }
  main {
    padding: 36px 20px 44px;
    align-items: start;
  }
  .form-shell {
    margin-top: min(6vh, 48px);
    padding: 28px 24px;
    border: 1px solid #e2e4de;
    border-radius: 16px;
    background: #ffffff;
    box-shadow: 0 1px 3px rgba(17, 19, 24, 0.04);
  }
  h1 {
    font-size: 26px;
  }
  .form-content :deep(input) {
    font-size: 16px;
  }
}

@media (max-width: 370px) {
  main {
    padding: 20px 14px 32px;
  }
  .form-shell {
    margin-top: 0;
    padding: 22px 18px;
  }
}
</style>
