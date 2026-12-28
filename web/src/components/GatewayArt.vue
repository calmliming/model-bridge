<script setup lang="ts">
import { computed, useId } from 'vue'
import { providerIcons } from '../catalog/providerIcons'

export type GatewayProviderId = 'openai' | 'claude' | 'gemini' | 'deepseek' | 'qwen' | 'kimi'

const props = withDefaults(
  defineProps<{
    theme?: 'light' | 'dark'
    activeProvider?: GatewayProviderId | null
  }>(),
  {
    theme: 'light',
    activeProvider: null,
  },
)

const uid = useId()
const isDark = computed(() => props.theme === 'dark')

const nodes: Array<{
  id: GatewayProviderId
  label: string
  protocol: string
  x: number
  y: number
  wire: string
}> = [
  { id: 'openai', label: 'OpenAI', protocol: 'Responses / Chat', x: 646, y: 42, wire: 'M 474 146 H 532 Q 546 146 546 132 V 56 Q 546 42 560 42 H 604' },
  { id: 'claude', label: 'Claude', protocol: 'Messages API', x: 646, y: 98, wire: 'M 474 155 H 556 Q 570 155 570 141 V 112 Q 570 98 584 98 H 604' },
  { id: 'gemini', label: 'Gemini', protocol: 'GenerateContent', x: 646, y: 154, wire: 'M 474 164 H 604' },
  { id: 'deepseek', label: 'DeepSeek', protocol: 'OpenAI Compat', x: 646, y: 210, wire: 'M 474 176 H 570 Q 584 176 584 190 V 196 Q 584 210 598 210 H 604' },
  { id: 'qwen', label: 'Qwen', protocol: 'DashScope Compat', x: 646, y: 266, wire: 'M 474 185 H 552 Q 566 185 566 199 V 252 Q 566 266 580 266 H 604' },
  { id: 'kimi', label: 'Kimi', protocol: 'Moonshot Compat', x: 646, y: 322, wire: 'M 474 194 H 528 Q 542 194 542 208 V 308 Q 542 322 556 322 H 604' },
]

function isHighlighted(id: GatewayProviderId) {
  return !props.activeProvider || props.activeProvider === id
}

function isFocused(id: GatewayProviderId) {
  return props.activeProvider === id
}
</script>

<template>
  <svg
    class="gateway-art"
    :class="isDark ? 'gateway-art--dark' : 'gateway-art--light'"
    viewBox="0 0 800 364"
    fill="none"
    aria-hidden="true"
  >
    <defs>
      <pattern :id="`${uid}-grid`" width="32" height="32" patternUnits="userSpaceOnUse">
        <path
          d="M 32 0 L 0 0 0 32"
          :stroke="isDark ? '#272c35' : '#e2e4de'"
          stroke-width="0.75"
          :stroke-opacity="isDark ? 0.55 : 0.72"
        />
      </pattern>
      <radialGradient :id="`${uid}-mask-grad`" cx="50%" cy="50%" r="54%">
        <stop offset="45%" stop-color="white" />
        <stop offset="100%" stop-color="white" stop-opacity="0" />
      </radialGradient>
      <mask :id="`${uid}-grid-mask`">
        <rect width="800" height="364" :fill="`url(#${uid}-mask-grad)`" />
      </mask>
      <linearGradient :id="`${uid}-bridge-beam`" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#1f4fe0" />
        <stop offset="55%" stop-color="#1683ba" />
        <stop offset="100%" stop-color="#0d8a7e" />
      </linearGradient>
      <linearGradient :id="`${uid}-bridge-beam-dark`" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#5d8af0" />
        <stop offset="55%" stop-color="#2ea6cb" />
        <stop offset="100%" stop-color="#37beb1" />
      </linearGradient>
    </defs>

    <!-- 建筑制图底层网格 -->
    <rect width="800" height="364" :fill="`url(#${uid}-grid)`" :mask="`url(#${uid}-grid-mask)`" />

    <!-- 四角精密校准十字丝 -->
    <g :stroke="isDark ? '#3a404c' : '#ced1c8'" stroke-width="1">
      <path d="M 18 24 H 30 M 24 18 V 30" />
      <path d="M 770 24 H 782 M 776 18 V 30" />
      <path d="M 18 340 H 30 M 24 334 V 346" />
      <path d="M 770 340 H 782 M 776 334 V 346" />
    </g>

    <!-- 左侧统一入口到网关核心的连接线 -->
    <g stroke-linecap="round">
      <path
        d="M 192 170 H 314"
        :stroke="isDark ? '#2f3642' : '#d5d8d0'"
        stroke-width="2"
      />
      <path
        d="M 192 170 H 314"
        :stroke="isDark ? `url(#${uid}-bridge-beam-dark)` : `url(#${uid}-bridge-beam)`"
        stroke-width="2"
        stroke-dasharray="28 110"
        class="signal-in"
      />
      <circle cx="192" cy="170" r="3.5" :fill="isDark ? '#5d8af0' : '#1f4fe0'" />
      <circle cx="314" cy="170" r="3.5" :fill="isDark ? '#37beb1' : '#0d8a7e'" />
    </g>

    <!-- 网关核心到右侧各模型服务商的路由总线 -->
    <g v-for="node in nodes" :key="node.id" stroke-linecap="round" stroke-linejoin="round">
      <path
        :d="node.wire"
        :stroke="isFocused(node.id)
          ? (isDark ? `url(#${uid}-bridge-beam-dark)` : `url(#${uid}-bridge-beam)`)
          : (isDark ? '#2a303c' : '#d8dbd3')"
        :stroke-width="isFocused(node.id) ? 2.2 : 1.35"
        :stroke-opacity="isHighlighted(node.id) ? 1 : 0.45"
        class="route-wire"
      />
      <path
        v-if="isHighlighted(node.id)"
        :d="node.wire"
        :stroke="isDark ? `url(#${uid}-bridge-beam-dark)` : `url(#${uid}-bridge-beam)`"
        :stroke-width="isFocused(node.id) ? 2.6 : 1.8"
        stroke-dasharray="18 140"
        class="signal-out"
      />
      <circle
        cx="604"
        :cy="node.y"
        :r="isFocused(node.id) ? 3.5 : 2.5"
        :fill="isFocused(node.id) ? (isDark ? '#37beb1' : '#0d8a7e') : (isDark ? '#49505b' : '#b7bbb0')"
      />
    </g>

    <!-- 左侧：应用接入端卡片 -->
    <g transform="translate(26 112)">
      <rect
        width="166"
        height="116"
        rx="12"
        :fill="isDark ? '#181b22' : '#ffffff'"
        :stroke="isDark ? '#303642' : '#d7dad2'"
        stroke-width="1"
      />
      <rect x="0" y="0" width="166" height="3" rx="1.5" :fill="isDark ? '#5d8af0' : '#1f4fe0'" />
      <text
        x="16"
        y="30"
        :fill="isDark ? '#f7f7f5' : '#111318'"
        font-size="13"
        font-weight="700"
        font-family="inherit"
      >
        应用客户端
      </text>
      <text
        x="16"
        y="50"
        :fill="isDark ? '#8b919c' : '#636a75'"
        font-size="11.5"
        font-family="inherit"
      >
        OpenAI / Claude SDK
      </text>
      <rect
        x="16"
        y="66"
        width="134"
        height="32"
        rx="7"
        :fill="isDark ? '#111318' : '#f7f7f5'"
        :stroke="isDark ? '#272c35' : '#e2e4de'"
      />
      <text
        x="26"
        y="86"
        :fill="isDark ? '#c3c7bf' : '#30353f'"
        font-size="11.5"
        font-weight="600"
        font-family="'JetBrains Mono', ui-monospace, monospace"
      >
        POST /v1/chat
      </text>
    </g>

    <!-- 中央：Model Bridge 建筑核心枢纽 -->
    <g transform="translate(314 78)">
      <!-- 外层精密双线框 -->
      <rect
        width="160"
        height="184"
        rx="16"
        :fill="isDark ? '#14171e' : '#ffffff'"
        :stroke="isDark ? '#38404f' : '#111318'"
        stroke-width="1.25"
      />
      <!-- 顶部钴蓝到翡翠青桥接线 -->
      <rect
        x="14"
        y="14"
        width="132"
        height="3"
        rx="1.5"
        :fill="isDark ? `url(#${uid}-bridge-beam-dark)` : `url(#${uid}-bridge-beam)`"
      />
      <!-- 品牌标识 -->
      <rect
        x="52"
        y="30"
        width="56"
        height="56"
        rx="12"
        :fill="isDark ? '#1c2028' : '#f7f7f5'"
        :stroke="isDark ? '#2c323e' : '#e2e4de'"
      />
      <image href="/brand/model-bridge-mark-320-v2.png" x="62" y="40" width="36" height="36" />
      <text
        x="80"
        y="108"
        text-anchor="middle"
        :fill="isDark ? '#f7f7f5' : '#111318'"
        font-size="13.5"
        font-weight="750"
        letter-spacing="-0.02em"
        font-family="inherit"
      >
        Model Bridge
      </text>
      <!-- 三项内核能力分隔线 -->
      <line x1="16" y1="122" x2="144" y2="122" :stroke="isDark ? '#272c35' : '#eff0ec'" />
      <text
        x="80"
        y="141"
        text-anchor="middle"
        :fill="isDark ? '#c3c7bf' : '#49505b'"
        font-size="11.5"
        font-family="inherit"
      >
        协议转换 · 密钥鉴权
      </text>
      <text
        x="80"
        y="162"
        text-anchor="middle"
        :fill="isDark ? '#8b919c' : '#636a75'"
        font-size="11.5"
        font-family="inherit"
      >
        加权路由 · 实时计量
      </text>
    </g>

    <!-- 右侧：6 大上游模型服务商节点 -->
    <g
      v-for="node in nodes"
      :key="`card-${node.id}`"
      :transform="`translate(604 ${node.y - 22})`"
      :opacity="isHighlighted(node.id) ? 1 : 0.42"
      class="provider-node"
    >
      <rect
        width="172"
        height="44"
        rx="10"
        :fill="isFocused(node.id)
          ? (isDark ? '#1d222c' : '#ffffff')
          : (isDark ? '#151820' : '#ffffff')"
        :stroke="isFocused(node.id)
          ? (isDark ? '#37beb1' : '#111318')
          : (isDark ? '#272c35' : '#e2e4de')"
        :stroke-width="isFocused(node.id) ? 1.4 : 1"
      />
      <rect
        x="8"
        y="8"
        width="28"
        height="28"
        rx="7"
        :fill="isDark ? '#f7f7f5' : '#f7f7f5'"
        :stroke="isDark ? 'transparent' : '#e2e4de'"
      />
      <image :href="providerIcons[node.id]" x="13" y="13" width="18" height="18" />
      <text
        x="45"
        y="21"
        :fill="isDark ? '#f7f7f5' : '#111318'"
        font-size="12.5"
        font-weight="650"
        font-family="inherit"
      >
        {{ node.label }}
      </text>
      <text
        x="45"
        y="35"
        :fill="isDark ? '#8b919c' : '#636a75'"
        font-size="10.5"
        font-family="'JetBrains Mono', ui-monospace, monospace"
      >
        {{ node.protocol }}
      </text>
    </g>
  </svg>
</template>

<style scoped>
.gateway-art {
  display: block;
  width: 100%;
  height: auto;
  overflow: visible;
  pointer-events: none;
}

.route-wire,
.provider-node {
  transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

@media (prefers-reduced-motion: no-preference) {
  .signal-in {
    animation: mb-flow-in 2.6s linear infinite;
  }
  .signal-out {
    animation: mb-flow-out 3.2s linear infinite;
  }
  @keyframes mb-flow-in {
    from {
      stroke-dashoffset: 138;
    }
    to {
      stroke-dashoffset: 0;
    }
  }
  @keyframes mb-flow-out {
    from {
      stroke-dashoffset: 158;
    }
    to {
      stroke-dashoffset: 0;
    }
  }
}
</style>
