<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { api } from '../api/client'
import GatewayArt, { type GatewayProviderId } from '../components/GatewayArt.vue'
import { providerIcons } from '../catalog/providerIcons'
import BrandLogo from '../components/BrandLogo.vue'
import { useMessage } from '../composables/useMessage'

type SnippetKey = 'curl' | 'python' | 'js'

interface RouteDemo {
  id: GatewayProviderId
  label: string
  model: string
  ingress: string
  upstream: string
  capability: string
  sampleReply: string
}

const auth = useAuthStore()
const message = useMessage()
const baseOrigin = window.location.origin
const section = ref('home')
const scrolled = ref(false)
const consoleRole = auth.preferredSessionRole()
const entry = consoleRole === 'admin' ? '/overview' : consoleRole === 'user' ? '/app' : '/login'
const github = 'https://github.com/calmliming/model-bridge'

const links = [
  { id: 'home', label: '概览' },
  { id: 'features', label: '核心能力' },
  { id: 'examples', label: '快速接入' },
]

const routeDemos: RouteDemo[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    model: 'gpt-6.2-sol',
    ingress: 'POST /v1/chat/completions',
    upstream: 'OpenAI Responses / Chat 通道池',
    capability: '通用推理 · 工具调用 · 流式输出',
    sampleReply: '{"id":"chatcmpl-9f2a","model":"gpt-6.2-sol","usage":{"total_tokens":418}}',
  },
  {
    id: 'claude',
    label: 'Claude',
    model: 'claude-opus-4-8',
    ingress: 'POST /v1/messages',
    upstream: 'Anthropic Messages 协议直通',
    capability: '复杂编程 · 长上下文 · 提示词缓存',
    sampleReply: '{"id":"msg_01k8","model":"claude-opus-4-8","usage":{"cache_read_input_tokens":2048}}',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    model: 'gemini-3.5-pro',
    ingress: 'POST /v1beta/models/:generateContent',
    upstream: 'Gemini 原生与兼容双协议适配',
    capability: '多模态理解 · 超长窗口 · 原生图片',
    sampleReply: '{"modelVersion":"gemini-3.5-pro","usageMetadata":{"totalTokenCount":512}}',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    model: 'deepseek-r2',
    ingress: 'POST /v1/chat/completions',
    upstream: 'DeepSeek 深度推理上游池',
    capability: '深度思考链 · 高性价比推理',
    sampleReply: '{"id":"ds-41a0","model":"deepseek-r2","usage":{"reasoning_tokens":312}}',
  },
  {
    id: 'qwen',
    label: 'Qwen',
    model: 'qwen3-max',
    ingress: 'POST /v1/chat/completions',
    upstream: '通义千问兼容调度池',
    capability: '中文长文本 · 代码与结构化输出',
    sampleReply: '{"id":"qw-88c1","model":"qwen3-max","usage":{"total_tokens":384}}',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    model: 'kimi-k2.5',
    ingress: 'POST /v1/chat/completions',
    upstream: 'Moonshot 长上下文通道',
    capability: '文档检索 · 联网与多轮对话',
    sampleReply: '{"id":"km-20d9","model":"kimi-k2.5","usage":{"total_tokens":446}}',
  },
]

const activeDemoId = ref<GatewayProviderId>('openai')
const activeDemo = computed(() => routeDemos.find((item) => item.id === activeDemoId.value) ?? routeDemos[0]!)

const providers = [
  ['openai', 'OpenAI'],
  ['claude', 'Claude'],
  ['gemini', 'Gemini'],
  ['deepseek', 'DeepSeek'],
  ['qwen', 'Qwen'],
  ['kimi', 'Kimi'],
  ['minimax', 'MiniMax'],
  ['zhipu', 'Zhipu'],
]

const activeTab = ref<SnippetKey>('curl')
const copiedCode = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null
const mobileMenuOpen = ref(false)

const systemSummary = ref<{
  registrationEnabled: boolean
  accounts: number
  requests: number
  providers: string[]
} | null>(null)

function handleScroll() {
  scrolled.value = window.scrollY > 12
  const nearEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4
  section.value = nearEnd && window.scrollY > 0
    ? 'examples'
    : links.reduce(
        (active, { id }) =>
          (document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) <= 130 ? id : active,
        'home',
      )
}

function handleResize() {
  handleScroll()
  if (window.innerWidth >= 768) mobileMenuOpen.value = false
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') mobileMenuOpen.value = false
}

function formatRequestCount(requests: number): string {
  if (!Number.isFinite(requests) || requests < 10_000) {
    return Math.max(0, Math.round(requests)).toLocaleString('zh-CN')
  }
  const wan = requests / 10_000
  return `${wan >= 100 ? wan.toFixed(0) : wan.toFixed(1)} 万`
}

const summaryRequests = computed(() =>
  systemSummary.value ? formatRequestCount(systemSummary.value.requests) : '',
)

onMounted(async () => {
  if (links.some((link) => '#' + link.id === location.hash)) {
    document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: 'instant' })
  } else {
    window.scrollTo({ top: 0, behavior: 'instant' })
  }
  handleScroll()
  window.addEventListener('scroll', handleScroll, { passive: true })
  window.addEventListener('resize', handleResize)
  window.addEventListener('keydown', handleKeydown)

  try {
    const { data } = await api.get('/auth/system-summary')
    systemSummary.value = data
  } catch {
    // Public summary is optional
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('scroll', handleScroll)
  window.removeEventListener('resize', handleResize)
  window.removeEventListener('keydown', handleKeydown)
  if (copyTimer) clearTimeout(copyTimer)
})

const features = [
  {
    title: '复用现有 SDK，切换模型不改架构',
    desc: '同时兼容 OpenAI Chat、Responses、Claude Messages 与 Gemini 原生协议。业务代码只需更改模型名称，即可在不同厂商间自由切换。',
    icon: 'M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z',
  },
  {
    title: '多账号池智能调度与无感故障切换',
    desc: '按分组与权重均衡分配请求，持续监测上游健康状态与限流冷却，异常发生时自动切换至可用账号，保障核心业务连续响应。',
    icon: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z',
  },
  {
    title: '面向项目与团队的细粒度密钥治理',
    desc: '为不同客户端签发独立 API Key，可精确配置允许访问的服务商范围、模型白名单、速率并发上限以及预算与订阅额度。',
    icon: 'M21 8.5a5.5 5.5 0 0 1-7.2 5.25L11 16.5H8.5V19H6v2H3v-4l7.2-7.2A5.5 5.5 0 1 1 21 8.5Z',
  },
  {
    title: '逐条可审计的成本账本与多模态支持',
    desc: '完整记录每次文本、图片与视频调用的输入输出 Token、缓存命中、首字延迟和实际扣费，让排查故障与成本核算一目了然。',
    icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z',
  },
]

const snippetTabs: Record<SnippetKey, string> = { curl: 'cURL', python: 'Python', js: 'JavaScript' }

const codeSnippets: Record<SnippetKey, string> = {
  curl: `curl ${baseOrigin}/v1/chat/completions \\
  -H "Authorization: Bearer $MB_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gpt-6.2-sol",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`,
  python: `import openai

client = openai.OpenAI(
    base_url="${baseOrigin}/v1",
    api_key="your-mb-api-key"
)

response = client.chat.completions.create(
    model="claude-opus-4-8",
    messages=[{"role": "user", "content": "Hello!"}]
)`,
  js: `import OpenAI from 'openai';

const openai = new OpenAI({
  baseURL: '${baseOrigin}/v1',
  apiKey: 'your-mb-api-key',
});

const response = await openai.chat.completions.create({
  model: 'gpt-6.2-sol',
  messages: [{ role: 'user', content: 'Hello!' }],
});`,
}

async function copySnippet() {
  try {
    await navigator.clipboard.writeText(codeSnippets[activeTab.value])
    copiedCode.value = true
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedCode.value = false
    }, 1800)
    message.success('代码已复制')
  } catch {
    message.warning('无法自动复制，请选中代码手动复制')
  }
}
</script>

<template>
  <div class="landing" @click="mobileMenuOpen = false">
    <header class="site-header" :class="{ 'is-scrolled': scrolled }">
      <div class="wrap nav-inner">
        <a href="#home" class="wordmark">
          <BrandLogo :size="34" />
          <span>Model Bridge</span>
        </a>
        <nav id="navigation" :class="{ open: mobileMenuOpen }" aria-label="主导航">
          <a
            v-for="link in links"
            :key="link.id"
            :href="'#' + link.id"
            :aria-current="section === link.id ? 'location' : undefined"
          >
            {{ link.label }}
          </a>
          <RouterLink to="/docs/api">API 文档</RouterLink>
        </nav>
        <div class="nav-actions">
          <a
            :href="github"
            class="github"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub 源码"
            title="GitHub 源码"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path
                d="M12 .7a11.6 11.6 0 0 0-3.67 22.61c.58.1.79-.25.79-.56v-2.2c-3.23.7-3.91-1.38-3.91-1.38-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.2 1.77 1.2 1.04 1.78 2.72 1.27 3.39.97.1-.75.4-1.27.74-1.56-2.58-.3-5.29-1.29-5.29-5.73 0-1.27.46-2.3 1.2-3.12-.12-.29-.52-1.47.12-3.07 0 0 .98-.31 3.2 1.19a11.1 11.1 0 0 1 5.8 0c2.22-1.5 3.2-1.19 3.2-1.19.64 1.6.24 2.78.12 3.07.75.82 1.2 1.85 1.2 3.12 0 4.45-2.71 5.43-5.3 5.72.42.36.79 1.07.79 2.16v3.22c0 .31.2.67.8.56A11.6 11.6 0 0 0 12 .7Z"
              />
            </svg>
          </a>
          <RouterLink :to="entry" class="btn btn-primary btn-sm">
            {{ consoleRole ? '进入控制台' : '登录控制台' }}
          </RouterLink>
          <button
            class="menu-trigger md:hidden"
            type="button"
            :aria-expanded="mobileMenuOpen"
            aria-controls="navigation"
            :aria-label="mobileMenuOpen ? '关闭导航菜单' : '打开导航菜单'"
            @click.stop="mobileMenuOpen = !mobileMenuOpen"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path :d="mobileMenuOpen ? 'M6 18 18 6M6 6l12 12' : 'M4 7h16M4 12h16M4 17h16'" />
            </svg>
          </button>
        </div>
      </div>
    </header>

    <main>
      <section id="home" class="hero">
        <div class="hero-backdrop" aria-hidden="true" />
        <div class="wrap hero-inner">
          <div class="hero-copy">
            <h1><span class="hero-phrase">一个接口，</span><span class="hero-phrase">桥接所有前沿模型</span></h1>
            <p class="hero-sub">
              兼容 OpenAI、Claude 与 Gemini 协议，统一管理上游账号池、密钥限额与实时费用。
            </p>
            <div class="hero-action">
              <RouterLink :to="entry" class="btn btn-primary hero-cta">
                {{ consoleRole ? '进入控制台' : '开始接入模型' }}
                <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                  <path d="M5 12h14m-6-6 6 6-6 6" />
                </svg>
              </RouterLink>
            </div>
          </div>

          <div class="workbench" aria-label="模型路由架构交互演示">
            <div class="workbench-bar">
              <div class="route-tabs" role="tablist" aria-label="选择模型服务商预览路由">
                <button
                  v-for="demo in routeDemos"
                  :key="demo.id"
                  type="button"
                  role="tab"
                  :aria-selected="activeDemoId === demo.id"
                  :class="{ active: activeDemoId === demo.id }"
                  @click="activeDemoId = demo.id"
                >
                  <img :src="providerIcons[demo.id]" alt="" width="16" height="16" />
                  <span>{{ demo.label }}</span>
                </button>
              </div>
              <div class="route-endpoint">
                <code>{{ activeDemo.ingress }}</code>
              </div>
            </div>

            <div class="workbench-stage">
              <GatewayArt theme="light" :active-provider="activeDemoId" />
            </div>

            <div class="workbench-readout">
              <div class="readout-cell">
                <span class="readout-label">请求模型</span>
                <code>{{ activeDemo.model }}</code>
              </div>
              <div class="readout-cell">
                <span class="readout-label">调度目标</span>
                <span class="readout-value">{{ activeDemo.upstream }}</span>
              </div>
              <div class="readout-cell readout-cell--wide">
                <span class="readout-label">响应计量</span>
                <code class="readout-json">{{ activeDemo.sampleReply }}</code>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="providers-band" aria-label="支持的主流模型家族">
        <div class="wrap">
          <div class="provider-ledger">
            <div v-for="[id, label] in providers" :key="id" class="provider-item">
              <img :src="providerIcons[id]" alt="" width="24" height="24" />
              <span>{{ label }}</span>
            </div>
          </div>
          <div v-if="systemSummary" class="platform-ledger">
            <div>
              <span class="ledger-label">已接入服务商</span>
              <strong>{{ systemSummary.providers.length }}</strong>
            </div>
            <div>
              <span class="ledger-label">上游调度账号</span>
              <strong>{{ systemSummary.accounts.toLocaleString('zh-CN') }}</strong>
            </div>
            <div>
              <span class="ledger-label">累计中转调用</span>
              <strong>{{ summaryRequests }}</strong>
            </div>
          </div>
        </div>
      </section>

      <section id="features" class="features">
        <div class="wrap features-split">
          <div class="features-lead">
            <h2>面向生产环境的模型调度底座</h2>
            <p>
              将多厂商密钥、账号配额、故障切换与费用核算收拢到同一层网关，让研发团队把精力留在产品体验本身。
            </p>
          </div>
          <div class="feature-ledger">
            <article v-for="feature in features" :key="feature.title" class="feature-row">
              <div class="feature-icon" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24">
                  <path :d="feature.icon" />
                </svg>
              </div>
              <div class="feature-copy">
                <h3>{{ feature.title }}</h3>
                <p>{{ feature.desc }}</p>
              </div>
            </article>
          </div>
        </div>
      </section>

      <section id="examples" class="examples">
        <div class="wrap examples-inner">
          <div class="examples-copy">
            <h2>数行配置，发出第一条请求</h2>
            <p>
              在控制台创建 API Key，将 Base URL 指向当前网关地址并填入密钥，即可沿用已有 SDK 调用任意授权模型。使用 cURL 时，把密钥写入环境变量
              <code>MB_KEY</code> 即可直接测试。
            </p>
            <RouterLink to="/docs/api" class="docs-link">
              阅读完整 API 文档
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 12h14m-6-6 6 6-6 6" />
              </svg>
            </RouterLink>
          </div>

          <div class="snippet">
            <div class="snippet-head">
              <div class="snippet-tabs" role="tablist" aria-label="选择客户端语言">
                <button
                  v-for="(label, key) in snippetTabs"
                  :key="key"
                  type="button"
                  role="tab"
                  :aria-selected="activeTab === key"
                  @click="activeTab = key"
                >
                  {{ label }}
                </button>
              </div>
              <button class="snippet-copy" type="button" @click="copySnippet">
                <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                  <path
                    v-if="copiedCode"
                    d="m5 12 4.5 4.5L19 7"
                  />
                  <path
                    v-else
                    d="M9 8h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V10q0-2 2-2Zm-6 8V4q0-2 2-2h10"
                  />
                </svg>
                <span>{{ copiedCode ? '已复制' : '复制代码' }}</span>
              </button>
            </div>
            <pre tabindex="0"><code>{{ codeSnippets[activeTab] }}</code></pre>
          </div>
        </div>
      </section>
    </main>

    <footer class="site-footer">
      <div class="wrap footer-inner">
        <div class="footer-brand">
          <BrandLogo :size="24" />
          <span>© {{ new Date().getFullYear() }} Model Bridge</span>
        </div>
        <div class="footer-links">
          <a :href="github" target="_blank" rel="noopener noreferrer">GitHub 源码</a>
          <RouterLink to="/docs/api">API 文档</RouterLink>
          <RouterLink :to="entry">{{ consoleRole ? '控制台' : '登录' }}</RouterLink>
        </div>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.landing {
  color: #111318;
  background: #f7f7f5;
  min-height: 100dvh;
}

.wrap {
  width: min(1160px, calc(100% - 48px));
  margin-inline: auto;
}

.landing svg:not(.gateway-art, [fill]) {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}

section {
  scroll-margin-top: 72px;
}

/* ============ 顶部单行导航（首屏无框融合，滚动后呈现精密发丝线分隔） ============ */
.site-header {
  position: fixed;
  inset: 0 0 auto;
  z-index: 30;
  border-bottom: 1px solid transparent;
  background: transparent;
  transition:
    background-color 200ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 200ms cubic-bezier(0.22, 1, 0.36, 1),
    backdrop-filter 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.site-header.is-scrolled {
  border-bottom-color: #e2e4de;
  background: rgba(247, 247, 245, 0.9);
  backdrop-filter: blur(14px);
}

.nav-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  height: 68px;
}

.wordmark {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 19px;
  font-weight: 800;
  letter-spacing: -0.04em;
  color: #111318;
  white-space: nowrap;
}

nav {
  display: flex;
  align-items: center;
  gap: clamp(20px, 2.8vw, 36px);
  font-size: 14px;
  font-weight: 500;
  color: #49505b;
}

nav a {
  position: relative;
  padding-block: 6px;
  transition: color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

nav a:hover,
nav a[aria-current] {
  color: #111318;
}

nav a[aria-current]::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -2px;
  height: 2px;
  border-radius: 2px;
  background: #1f4fe0;
}

.nav-actions {
  display: flex;
  align-items: center;
  gap: 16px;
}

.github {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  color: #49505b;
  transition:
    color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.github:hover {
  color: #111318;
  background: #eff0ec;
}

.menu-trigger {
  display: none;
  place-items: center;
  width: 38px;
  height: 38px;
  border-radius: 8px;
  border: 1px solid #e2e4de;
  background: #ffffff;
  color: #111318;
}

/* ============ 居中建筑感首屏 + 宽幅实时路由交互工作台 ============ */
.hero {
  position: relative;
  overflow: hidden;
  padding-top: 96px;
  padding-bottom: 56px;
}

.hero-backdrop {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(to right, rgba(17, 19, 24, 0.045) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(17, 19, 24, 0.045) 1px, transparent 1px);
  background-size: 48px 48px;
  mask-image: radial-gradient(ellipse 76% 64% at 50% 24%, #000 35%, transparent 100%);
}

.hero-inner {
  position: relative;
  z-index: 1;
}

.hero-copy {
  max-width: 980px;
  margin-inline: auto;
  text-align: center;
}

h1 {
  font-size: clamp(2.15rem, 4.4vw, 3.65rem);
  font-weight: 800;
  line-height: 1.12;
  letter-spacing: -0.04em;
  color: #111318;
  text-wrap: balance;
}

.hero-phrase {
  display: inline-block;
}

.hero-sub {
  max-width: 58ch;
  margin: 14px auto 0;
  font-size: 15px;
  line-height: 1.75;
  color: #49505b;
  text-wrap: balance;
}

.hero-action {
  margin-top: 22px;
  display: flex;
  justify-content: center;
}

.hero-cta {
  min-height: 46px;
  padding-inline: 24px;
  border-radius: 10px;
  font-size: 15px;
}

/* 交互式架构舞台 */
.workbench {
  margin-top: 30px;
  border: 1px solid #dcded8;
  border-radius: 16px;
  background: #ffffff;
  box-shadow:
    0 24px 56px -28px rgba(17, 19, 24, 0.16),
    0 2px 8px -2px rgba(17, 19, 24, 0.04);
  overflow: hidden;
}

.workbench-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 16px;
  border-bottom: 1px solid #e2e4de;
  background: #f7f7f5;
}

.route-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid #e2e4de;
  border-radius: 9px;
  background: #eff0ec;
}

.route-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: #49505b;
  transition:
    background-color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.route-tabs button:hover {
  color: #111318;
}

.route-tabs button.active {
  background: #ffffff;
  color: #111318;
  font-weight: 650;
  box-shadow: 0 1px 2px rgba(17, 19, 24, 0.08);
}

.route-endpoint {
  font-family: theme('fontFamily.mono');
  font-size: 13px;
  color: #49505b;
}

.workbench-stage {
  padding: 14px 20px;
  background: #ffffff;
}

.workbench-stage :deep(.gateway-art) {
  max-height: 326px;
  width: auto;
  max-width: 100%;
  margin-inline: auto;
}

.workbench-readout {
  display: grid;
  grid-template-columns: minmax(160px, 0.8fr) minmax(200px, 1fr) minmax(0, 1.7fr);
  border-top: 1px solid #e2e4de;
  background: #fafaf8;
}

.readout-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 13px 18px;
}

.readout-cell + .readout-cell {
  border-left: 1px solid #e2e4de;
}

.readout-label {
  font-size: 13px;
  font-weight: 500;
  color: #636a75;
}

.readout-value {
  font-size: 13px;
  font-weight: 600;
  color: #111318;
}

.readout-cell code {
  font-family: theme('fontFamily.mono');
  font-size: 13px;
  font-weight: 600;
  color: #1f4fe0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.readout-cell .readout-json {
  font-weight: 500;
  color: #0d8a7e;
}

/* ============ 兼容模型厂商带 ============ */
.providers-band {
  border-block: 1px solid #e2e4de;
  background: #ffffff;
}

.provider-ledger {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  align-items: center;
  padding-block: 26px;
  gap: 12px;
}

.provider-item {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: #30353f;
}

.provider-item img {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
}

.platform-ledger {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border-top: 1px solid #eff0ec;
  padding-block: 20px;
}

.platform-ledger > div {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 10px;
  font-variant-numeric: tabular-nums;
}

.platform-ledger > div + div {
  border-left: 1px solid #eff0ec;
}

.ledger-label {
  font-size: 13px;
  color: #636a75;
}

.platform-ledger strong {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #111318;
}

/* ============ 非对称编辑风核心能力账本 ============ */
.features {
  padding-block: clamp(68px, 7.5vw, 108px);
}

.features-split {
  display: grid;
  grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.35fr);
  gap: clamp(32px, 5vw, 72px);
  align-items: start;
}

.features-lead {
  position: sticky;
  top: 96px;
}

h2 {
  font-size: clamp(1.625rem, 2.6vw, 2.25rem);
  font-weight: 750;
  line-height: 1.18;
  letter-spacing: -0.035em;
  color: #111318;
  text-wrap: balance;
}

.features-lead p,
.examples-copy p {
  margin-top: 16px;
  max-width: 52ch;
  font-size: 15px;
  line-height: 1.75;
  color: #49505b;
}

.feature-ledger {
  border-top: 1px solid #dcded8;
}

.feature-row {
  display: grid;
  grid-template-columns: 40px minmax(0, 1fr);
  gap: 18px;
  padding-block: 26px;
  border-bottom: 1px solid #e2e4de;
}

.feature-icon {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border: 1px solid #e2e4de;
  border-radius: 10px;
  background: #ffffff;
  color: #111318;
}

.feature-copy h3 {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #111318;
}

.feature-copy p {
  margin-top: 8px;
  max-width: 60ch;
  font-size: 15px;
  line-height: 1.75;
  color: #49505b;
}

/* ============ 快速接入代码台 ============ */
.examples {
  border-top: 1px solid #e2e4de;
  background: #ffffff;
  padding-block: clamp(68px, 7.5vw, 104px);
}

.examples-inner {
  display: grid;
  grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.35fr);
  gap: clamp(28px, 5vw, 64px);
  align-items: center;
}

.examples-copy code {
  font-family: theme('fontFamily.mono');
  font-size: 13px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid #e2e4de;
  background: #f7f7f5;
  color: #111318;
}

.docs-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 22px;
  font-size: 15px;
  font-weight: 600;
  color: #1f4fe0;
  transition: color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.docs-link:hover {
  color: #183eb8;
  text-decoration: underline;
  text-underline-offset: 4px;
}

.snippet {
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid #242934;
  background: #111318;
  box-shadow: 0 22px 48px -24px rgba(17, 19, 24, 0.35);
}

.snippet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 16px 0 12px;
  border-bottom: 1px solid #232833;
  background: #161921;
}

.snippet-tabs {
  display: flex;
  gap: 4px;
}

.snippet-tabs button {
  padding: 13px 12px;
  border-bottom: 2px solid transparent;
  font-size: 13px;
  font-weight: 500;
  color: #8b919c;
  transition:
    color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.snippet-tabs button:hover {
  color: #eff0ec;
}

.snippet-tabs button[aria-selected='true'] {
  color: #ffffff;
  border-bottom-color: #37beb1;
}

.snippet-copy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid #2a303d;
  background: #1c202a;
  font-size: 13px;
  font-weight: 500;
  color: #c3c7bf;
  transition:
    color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.snippet-copy:hover {
  color: #ffffff;
  border-color: #464e61;
}

.snippet pre {
  margin: 0;
  padding: 22px 24px;
  min-height: 260px;
  overflow-x: auto;
  font-family: theme('fontFamily.mono');
  font-size: 13px;
  line-height: 1.8;
  color: #e6ebf5;
}

/* ============ 页脚 ============ */
.site-footer {
  border-top: 1px solid #e2e4de;
  background: #f7f7f5;
}

.footer-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-block: 28px;
  font-size: 13px;
  color: #636a75;
}

.footer-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 500;
}

.footer-links {
  display: flex;
  align-items: center;
  gap: 24px;
}

.footer-links a {
  transition: color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.footer-links a:hover {
  color: #111318;
}

/* ============ 响应式 ============ */
@media (max-width: 1023px) {
  .wrap {
    width: calc(100% - 36px);
  }
  .provider-ledger {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 18px 8px;
  }
  .features-split,
  .examples-inner {
    grid-template-columns: minmax(0, 1fr);
  }
  .features-lead {
    position: static;
  }
  .workbench-readout {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .readout-cell--wide {
    grid-column: 1 / -1;
    border-left: 0 !important;
    border-top: 1px solid #e2e4de;
  }
}

@media (max-width: 767px) {
  .wrap {
    width: calc(100% - 32px);
  }
  .nav-inner {
    height: 60px;
  }
  .wordmark {
    font-size: 17px;
  }
  .github {
    display: none;
  }
  .menu-trigger {
    display: grid;
  }
  nav {
    display: none;
    position: absolute;
    inset: 100% 0 auto;
    border-bottom: 1px solid #e2e4de;
    background: #ffffff;
    padding: 10px 18px 18px;
    box-shadow: 0 14px 28px -12px rgba(17, 19, 24, 0.14);
  }
  nav.open {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
  }
  nav a {
    padding: 10px 4px;
  }
  nav a[aria-current]::after {
    display: none;
  }
  .hero {
    padding-top: 88px;
    padding-bottom: 42px;
  }
  h1 {
    font-size: clamp(1.95rem, 8.6vw, 2.5rem);
  }
  .workbench {
    margin-top: 32px;
  }
  .workbench-bar {
    padding: 10px 12px;
  }
  .route-tabs {
    width: 100%;
    overflow-x: auto;
    flex-wrap: nowrap;
  }
  .route-tabs button {
    flex-shrink: 0;
  }
  .route-endpoint {
    display: none;
  }
  .workbench-stage {
    padding: 12px;
  }
  .workbench-readout {
    grid-template-columns: minmax(0, 1fr);
  }
  .readout-cell + .readout-cell {
    border-left: 0;
    border-top: 1px solid #e2e4de;
  }
  .provider-ledger {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding-block: 20px;
  }
  .platform-ledger {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  .platform-ledger > div {
    justify-content: space-between;
  }
  .platform-ledger > div + div {
    border-left: 0;
    border-top: 1px solid #eff0ec;
    padding-top: 10px;
  }
  .feature-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
  .snippet pre {
    padding: 16px;
    min-height: 220px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
}
</style>
