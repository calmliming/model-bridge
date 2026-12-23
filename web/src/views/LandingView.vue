<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { api } from '../api/client'
import GatewayArt from '../components/GatewayArt.vue'
import { providerIcons } from '../catalog/providerIcons'
import BrandLogo from '../components/BrandLogo.vue'
import { useMessage } from '../composables/useMessage'

type SnippetKey = 'curl' | 'python' | 'js'

const auth = useAuthStore()
const message = useMessage()
const baseOrigin = window.location.origin
const section = ref('home')
const consoleRole = auth.preferredSessionRole()
const entry = consoleRole === 'admin' ? '/overview' : consoleRole === 'user' ? '/app' : '/login'
const links = [
  { id: 'home', label: '首页' },
  { id: 'features', label: '核心功能' },
  { id: 'examples', label: '接入示例' },
]
const providers = [
  ['openai', 'OpenAI'], ['claude', 'Claude'], ['gemini', 'Gemini'],
  ['deepseek', 'DeepSeek'], ['qwen', 'Qwen'], ['kimi', 'Kimi'],
]
const github = 'https://github.com/calmliming/model-bridge'
const activeTab = ref<SnippetKey>('curl')
const mobileMenuOpen = ref(false)

const systemSummary = ref<{
  registrationEnabled: boolean
  accounts: number
  requests: number
  providers: string[]
} | null>(null)

function handleScroll() {
  const nearEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4
  section.value = nearEnd && window.scrollY > 0 ? 'examples' : links.reduce((active, { id }) =>
    (document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) <= 130 ? id : active, 'home')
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
  if (links.some(link => '#' + link.id === location.hash)) {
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
    // Ignore error
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('scroll', handleScroll)
  window.removeEventListener('resize', handleResize)
  window.removeEventListener('keydown', handleKeydown)
})

const features = [
  {
    title: '统一接口',
    desc: '沿用 OpenAI SDK，通过模型名称切换服务商，复用已有的调用代码。',
    icon: 'M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z'
  },
  {
    title: '自动调度',
    desc: '按权重分配请求，持续检查账号状态，遇到异常时切换到可用资源。',
    icon: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z'
  },
  {
    title: '用量控制',
    desc: '为不同项目配置独立的 API Key，按需限制可用模型、调用频率和额度。',
    icon: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z'
  },
  {
    title: '费用分析',
    desc: '按模型、用户或密钥查看调用趋势和费用，在请求日志中排查异常。',
    icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z'
  }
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
  js: `const OpenAI = require('openai');
const openai = new OpenAI({
  baseURL: '${baseOrigin}/v1',
  apiKey: 'your-mb-api-key',
});

openai.chat.completions.create({
  model: 'gpt-6.2-sol',
  messages: [{ role: 'user', content: 'Hello!' }],
}).then(console.log);`
}

async function copySnippet() {
  try { await navigator.clipboard.writeText(codeSnippets[activeTab.value]); message.success('代码已复制') }
  catch { message.warning('无法自动复制，请选中代码手动复制') }
}
</script>

<template>
  <div class="landing" @click="mobileMenuOpen = false">
    <header class="site-header">
      <div class="wrap nav-inner">
        <a href="#home" class="wordmark"><BrandLogo :size="40" />Model Bridge</a>
        <nav id="navigation" :class="{ open: mobileMenuOpen }" aria-label="主导航">
          <a v-for="link in links" :key="link.id" :href="'#' + link.id" :aria-current="section === link.id ? 'location' : undefined">
            {{ link.label }}
          </a>
          <RouterLink to="/docs/api">API 文档</RouterLink>
        </nav>
        <div class="nav-actions">
          <a :href="github" class="github" target="_blank" rel="noopener noreferrer" aria-label="GitHub 源码" title="GitHub 源码">
            <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 .7a11.6 11.6 0 0 0-3.67 22.61c.58.1.79-.25.79-.56v-2.2c-3.23.7-3.91-1.38-3.91-1.38-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.2 1.77 1.2 1.04 1.78 2.72 1.27 3.39.97.1-.75.4-1.27.74-1.56-2.58-.3-5.29-1.29-5.29-5.73 0-1.27.46-2.3 1.2-3.12-.12-.29-.52-1.47.12-3.07 0 0 .98-.31 3.2 1.19a11.1 11.1 0 0 1 5.8 0c2.22-1.5 3.2-1.19 3.2-1.19.64 1.6.24 2.78.12 3.07.75.82 1.2 1.85 1.2 3.12 0 4.45-2.71 5.43-5.3 5.72.42.36.79 1.07.79 2.16v3.22c0 .31.2.67.8.56A11.6 11.6 0 0 0 12 .7Z"/>
            </svg>
          </a>
          <RouterLink :to="entry" class="btn btn-primary">
            {{ consoleRole ? '进入控制台' : '登录控制台' }}
            <svg viewBox="0 0 24 24" class="h-4 w-4" aria-hidden="true"><path d="M6 18 18 6M7 6h11v11"/></svg>
          </RouterLink>
          <button class="menu-trigger md:hidden" :aria-expanded="mobileMenuOpen" aria-controls="navigation"
            :aria-label="mobileMenuOpen ? '关闭导航菜单' : '打开导航菜单'" @click.stop="mobileMenuOpen = !mobileMenuOpen">
            <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
              <path :d="mobileMenuOpen ? 'M6 18 18 6M6 6l12 12' : 'M3 6h18M3 12h18M3 18h18'" />
            </svg>
          </button>
        </div>
      </div>
    </header>
    <main>
      <section id="home" class="hero">
        <div class="wrap hero-inner">
          <div class="hero-copy">
            <div class="eyebrow">
              <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
                <path d="m12 3 10 5-10 5L2 8l10-5ZM2 12l10 5 10-5M2 16l10 5 10-5" />
              </svg>
              AI API GATEWAY
            </div>
            <h1>一个 API，<br />连接<span>主流大模型</span></h1>
            <p>通过兼容 OpenAI 的统一接口调用 GPT、Claude、Gemini 等模型，集中管理密钥、用量和费用。</p>
            <div class="hero-actions">
              <RouterLink :to="entry" class="btn btn-primary">
                {{ consoleRole ? '进入控制台' : '开始使用' }}
                <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path d="M4 12h16m-7-7 7 7-7 7"/></svg>
              </RouterLink>
              <RouterLink to="/docs/api" class="btn btn-secondary">
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14" /></svg>
                查看文档
              </RouterLink>
            </div>
          </div>
          <GatewayArt class="hero-graphic" />
        </div>
      </section>

      <div class="brands" aria-label="兼容的模型系列">
        <div class="wrap brand-row">
          <div v-for="[id, label] in providers" :key="id" :class="id">
            <img :src="providerIcons[id]" alt="" width="32" height="32" />
            {{ label }}
          </div>
        </div>
      </div>

      <section id="features" class="features wrap">
        <h2>从模型接入到用量管理</h2>
        <div class="feature-grid">
          <article v-for="feature in features" :key="feature.title">
            <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true"><path :d="feature.icon" /></svg>
            <h3>{{ feature.title }}</h3>
            <p>{{ feature.desc }}</p>
          </article>
        </div>
        <div v-if="systemSummary" class="summary">
          <span>已接入 <b>{{ systemSummary.providers.length }}</b> 个服务商</span>
          <span><b>{{ systemSummary.accounts.toLocaleString('zh-CN') }}</b> 个上游账号</span>
          <span>累计 <b>{{ summaryRequests }}</b> 次调用</span>
        </div>
      </section>

      <section id="examples" class="examples">
        <div class="wrap examples-inner">
          <div>
            <h2>发送第一条请求</h2>
            <p>在控制台创建 API Key，替换示例中的密钥，再选择该密钥有权访问的模型。使用 cURL 时，将密钥设为环境变量 <code>MB_KEY</code>。</p>
            <RouterLink to="/docs/api" class="inline-flex items-center gap-2 font-semibold text-primary-600 hover:underline">
              阅读 API 文档
              <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16m-7-7 7 7-7 7" /></svg>
            </RouterLink>
          </div>
          <div class="snippet">
            <div class="flex items-center justify-between border-b border-white/10 pl-3 pr-4">
              <div role="group" aria-label="代码示例">
                <button v-for="(label, key) in snippetTabs" :key="key" type="button" :aria-pressed="activeTab === key" @click="activeTab = key">{{ label }}</button>
              </div>
              <button class="copy" type="button" aria-label="复制代码" title="复制代码" @click="copySnippet">
                <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M9 8h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V10q0-2 2-2Zm-6 8V4q0-2 2-2h10" /></svg>
                <span class="hidden sm:inline">复制代码</span>
              </button>
            </div>
            <pre tabindex="0"><code>{{ codeSnippets[activeTab] }}</code></pre>
          </div>
        </div>
      </section>
    </main>
    <footer class="wrap">
      <span>© {{ new Date().getFullYear() }} Model Bridge</span>
      <a :href="github" target="_blank" rel="noopener noreferrer">GitHub 源码</a>
      <RouterLink to="/docs/api">API 文档</RouterLink>
    </footer>
  </div>
</template>

<style scoped>
.landing { color: #101d38; background: white; }
.wrap { width: min(1184px, 88%); margin-inline: auto; }
.landing svg:not(.gateway-art, [fill]) {
  fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
}
section { scroll-margin-top: 74px; }
.site-header {
  position: sticky; top: 0; z-index: 10; border-bottom: 1px solid #e9edf6;
  background: rgb(255 255 255 / .94); backdrop-filter: blur(14px);
}
.nav-inner, .wordmark, nav, .nav-actions, .hero-actions, footer, .brand-row, .brand-row div {
  display: flex; align-items: center;
}
.nav-inner { height: 74px; justify-content: space-between; gap: 16px; }
.wordmark { gap: 9px; font-size: 21px; font-weight: 750; letter-spacing: -.045em; white-space: nowrap; }
nav { align-self: stretch; gap: clamp(22px, 3vw, 42px); color: #495775; font-size: 15px; font-weight: 500; }
nav a { position: relative; display: grid; place-items: center; height: 100%; }
nav a:hover, nav a[aria-current], footer a:hover, .github:hover { @apply text-primary-600; }
nav a[aria-current]::after {
  content: ''; position: absolute; bottom: 0; height: 3px; width: 100%; border-radius: 3px 3px 0 0;
  background: currentColor;
}
.nav-actions { gap: 22px; }
.nav-actions .btn { min-height: 39px; }
.hero {
  overflow: hidden; background:
    radial-gradient(ellipse 48% 80% at 76% 57%, #dfebff99, transparent),
    linear-gradient(110deg, #fff 17%, #f6f9ff 95%);
}
.hero-inner {
  display: grid; align-items: center; grid-template-columns: 45% 55%;
  min-height: clamp(485px, 41vw, 592px); padding-block: 40px;
}
.hero-copy { z-index: 1; }
.eyebrow {
  @apply inline-flex items-center gap-2 text-primary-600;
  font-size: 13px; font-weight: 700; letter-spacing: .11em;
}
h1 {
  font-size: clamp(46px, 4.85vw, 70px); line-height: 1.19; font-weight: 800;
  margin-top: 20px; letter-spacing: -.047em;
}
h1 span { @apply text-primary-600; }
.hero-copy p { max-width: 465px; text-wrap: balance; margin: 23px 0 32px; color: #51617d; font-size: clamp(16px, 1.28vw, 18px); line-height: 1.85; }
.hero-actions { gap: 15px; }
.hero-actions a { min-height: 50px; min-width: 147px; font-size: 16px; gap: 10px; border-radius: 10px; }
.hero-actions .btn-primary { box-shadow: 0 5px 14px #2856ed30; }
.hero-graphic { width: 107%; margin-left: 1%; }
.brands { border-block: 1px solid #e6ebf5; }
.brand-row { justify-content: space-between; padding: 37px 8px; }
.brand-row div { gap: 9px; color: #28364c; font-size: clamp(18px, 1.65vw, 24px); font-weight: 650; letter-spacing: -.04em; }
.brand-row img { width: 1.32em; height: 1.32em; }
.brand-row .claude { font-family: Georgia, serif; font-size: clamp(20px, 1.9vw, 28px); }
.brand-row .gemini { font-weight: 500; }
.brand-row .kimi { font-weight: 800; }
h2 { font-weight: 730; letter-spacing: -.03em; font-size: clamp(26px, 2.4vw, 36px); }
.features { padding-block: clamp(60px, 6vw, 94px); }
.features h2 { text-align: center; margin-bottom: 44px; }
.feature-grid { display: grid; grid-template-columns: repeat(4, 1fr); }
article { padding-inline: 32px; border-left: 1px solid #e3e9f5; }
article:first-child { padding-left: 0; border: none; }
article:last-child { padding-right: 0; }
article svg { @apply text-primary-600; }
h3 { font-size: 19px; font-weight: 650; margin: 18px 0 9px; }
article p, .examples p { color: #586884; font-size: 15px; line-height: 1.85; }
.summary { @apply mt-12 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-gray-500; }
.summary b { @apply text-primary-700; }
.examples { @apply bg-gray-50; }
.examples-inner { display: grid; grid-template-columns: minmax(0, .85fr) minmax(0, 1.4fr); gap: 8%; align-items: center; padding: 84px 0; }
.examples p { margin: 18px 0 24px; }
.snippet { @apply overflow-hidden rounded-2xl bg-gray-950 text-[13px] text-slate-400 shadow-lg; }
.snippet button { padding: 16px 12px; border-bottom: 2px solid transparent; }
.snippet button[aria-pressed="true"] { color: white; border-color: #638aff; }
.snippet button:hover { color: white; }
.snippet .copy { display: flex; gap: 6px; align-items: center; padding: 10px 0; }
.snippet pre { padding: 24px; min-height: 300px; overflow: auto; color: #d3e3ff; line-height: 1.8; }
footer { gap: 24px; padding-block: 32px; font-size: 14px; color: #586884; }
footer span { margin-right: auto; }
@media (max-width: 1023px) {
  .wrap { width: 92%; }
  .hero-inner { grid-template-columns: 48% 52%; }
  h1 { font-size: 5.4vw; }
  .hero-copy p { font-size: 15px; }
  .hero-actions a { min-width: 128px; }
  .feature-grid { grid-template-columns: repeat(2, 1fr); gap: 28px; }
  article { padding: 0; border: none; }
  .examples-inner { gap: 28px; }
  .github { display: none; }
}
@media (max-width: 767px) {
  .wrap { width: calc(100% - 36px); }
  .nav-inner { height: 62px; gap: 8px; }
  .wordmark { font-size: 17px; gap: 5px; }
  .wordmark :deep(img) { max-width: 32px; }
  .nav-actions { gap: 10px; }
  .nav-actions .btn { font-size: 13px; padding: 6px 10px; min-height: 35px; gap: 4px; }
  nav { display: none; position: absolute; inset: 100% 0 auto; background: white; padding: 8px 18px 16px; box-shadow: 0 12px 16px #182b4e12; }
  nav.open { display: block; }
  nav a { height: 42px; justify-items: start; }
  nav a[aria-current]::after { display: none; }
  .hero-inner { grid-template-columns: 1fr; text-align: center; padding-block: 44px 12px; }
  h1 { font-size: clamp(35px, 10.8vw, 55px); margin-top: 14px; }
  .eyebrow { font-size: 11px; }
  .hero-copy p { margin: 16px auto 22px; }
  .hero-actions { justify-content: center; gap: 10px; }
  .hero-actions a { font-size: 14px; min-height: 44px; min-width: 120px; gap: 6px; }
  .hero-graphic { margin: 18px auto 0; width: min(100%, 430px); }
  .brand-row { display: grid; grid-template-columns: repeat(3, 1fr); justify-items: center; gap: 22px 4px; padding: 24px 0; }
  .brand-row div { font-size: clamp(13px, 3.8vw, 18px); gap: 4px; }
  .brand-row .claude { font-size: clamp(15px, 4.3vw, 20px); }
  .features, .examples-inner { padding-block: 46px; }
  .features h2 { margin-bottom: 30px; }
  .feature-grid { gap: 24px 16px; }
  h3 { font-size: 16px; margin: 12px 0 6px; }
  article p { font-size: 14px; }
  .examples-inner { grid-template-columns: minmax(0, 1fr); }
  .snippet button { padding: 13px 7px; font-size: 12px; }
  .snippet pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 16px; min-height: 268px; font-size: 12px; }
  footer { flex-wrap: wrap; gap: 12px; font-size: 12px; }
}
@media (max-width: 359px) {
  .nav-actions .btn svg { display: none; }
  .wordmark { font-size: 15px; }
}
</style>
