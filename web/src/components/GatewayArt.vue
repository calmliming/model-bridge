<script setup lang="ts">
import { providerIcons } from '../catalog/providerIcons'

// Coordinates use a 2:1 isometric grid. The paths run underneath each tile.
const nodes = [
  { id: 'openai', x: 173, y: 108, wire: 'M173 130v20q0 9 12 15l185 93' },
  { id: 'claude', x: 554, y: 86, wire: 'M554 108v24q0 10-12 16l-172 86' },
  { id: 'gemini', x: 648, y: 253, wire: 'M648 275l-76 38q-12 6-24 0l-120-60' },
  { id: 'grok', x: 80, y: 260, wire: 'M80 282l76 38q12 6 24 0l120-60' },
  { id: 'qwen', x: 207, y: 425, wire: 'M207 447v-39q0-10 12-16l151-76' },
  { id: 'deepseek', x: 538, y: 415, wire: 'M538 437v-32q0-10-12-16l-156-78' },
]
</script>

<template>
  <svg class="gateway-art" viewBox="0 0 740 540" fill="none" aria-hidden="true">
    <defs>
      <pattern id="mb-grid" width="96" height="48" patternUnits="userSpaceOnUse" x="34">
        <path d="M0 0 96 48M0 48 96 0" stroke="#759aff" stroke-opacity=".21" stroke-width=".85" />
        <circle cx="48" cy="24" r="1.6" fill="#99b6ff" />
      </pattern>
      <radialGradient id="mb-fade">
        <stop offset=".37" stop-color="white" />
        <stop offset="1" stop-color="white" stop-opacity="0" />
      </radialGradient>
      <mask id="mb-plane">
        <ellipse cx="370" cy="284" rx="505" ry="290" fill="url(#mb-fade)" />
      </mask>
      <linearGradient id="mb-porcelain" x1="0" y1="0" x2=".25" y2="1">
        <stop stop-color="#e5efff" />
        <stop offset=".26" stop-color="white" />
        <stop offset=".63" stop-color="#fdfdff" />
        <stop offset="1" stop-color="#dbe7ff" />
      </linearGradient>
      <linearGradient id="mb-edge">
        <stop stop-color="#aac2fa" />
        <stop offset=".045" stop-color="#e3ecff" />
        <stop offset=".46" stop-color="#bbd0ff" />
        <stop offset=".5" stop-color="#e8f2ff" />
        <stop offset=".54" stop-color="#a5c1ff" />
        <stop offset=".94" stop-color="#d2e1ff" />
        <stop offset="1" stop-color="#9ab7f3" />
      </linearGradient>
      <linearGradient id="mb-core">
        <stop stop-color="#1754ea" />
        <stop offset=".035" stop-color="#4e91ff" />
        <stop offset=".14" stop-color="#336eff" />
        <stop offset=".45" stop-color="#1144ea" />
        <stop offset=".5" stop-color="#6d9fff" />
        <stop offset=".56" stop-color="#2c62ff" />
        <stop offset=".92" stop-color="#1647d7" />
        <stop offset="1" stop-color="#588cff" />
      </linearGradient>
      <linearGradient id="mb-glass" x2="0" y2="1">
        <stop stop-color="#678dff" stop-opacity=".12" />
        <stop offset=".7" stop-color="#659eff" stop-opacity=".38" />
        <stop offset="1" stop-color="#ecfcff" stop-opacity=".9" />
      </linearGradient>
      <filter id="mb-blur" x="-60%" y="-80%" width="220%" height="260%" color-interpolation-filters="sRGB">
        <feGaussianBlur stdDeviation="18" />
      </filter>
      <path id="mb-top" d="M-129 -12 -22 -68Q0 -79 22 -68L129 -12Q151 0 129 12L22 68Q0 79 -22 68L-129 12Q-151 0 -129 -12Z" />
      <path id="mb-side" d="M-140 0Q-140 6 -129 12L-22 68Q0 79 22 68L129 12Q140 6 140 0V26Q140 32 129 38L22 94Q0 105 -22 94L-129 38Q-140 32 -140 26Z" />
      <g id="mb-tile">
        <use href="#mb-top" y="38" fill="#3063cf" opacity=".32" filter="url(#mb-blur)" />
        <use href="#mb-side" fill="url(#mb-edge)" stroke="#a6c1f8" stroke-width="1.5" />
        <use href="#mb-top" fill="url(#mb-porcelain)" stroke="#bccffd" stroke-width="2" />
        <use href="#mb-top" transform="scale(.98)" stroke="white" stroke-width="3" />
      </g>
    </defs>

    <g mask="url(#mb-plane)">
      <path d="M-200 0h1140v540H-200z" fill="url(#mb-grid)" />
      <g stroke="#89adff" stroke-width="1.5">
        <path d="M-50 360 188 241Q200 235 212 241L300 285M174 0 404 115Q416 121 428 115L658 0M780 398 605 311" />
        <path d="M-15 94 160 181M632 152 742 97M80 480 166 437M329 330 622 477M242 553 420 464Q432 458 444 464L560 522" stroke-dasharray="4 6" />
      </g>
    </g>
    <g fill="#84aaff" stroke="white" stroke-width="2">
      <circle cx="106" cy="282" r="4" /><circle cx="265" cy="46" r="4" />
      <circle cx="616" cy="317" r="4.5" /><circle cx="425" cy="463" r="4" />
    </g>
    <g v-for="node in nodes" :key="node.id" stroke-linecap="round">
      <path :d="node.wire" stroke="#d0e0ff" stroke-width="7" />
      <path :d="node.wire" stroke="#fff" stroke-width="5" />
      <path :d="node.wire" stroke="#709eff" stroke-width="2" />
      <path :d="node.wire" class="signal" stroke="#1455ff" stroke-width="4" stroke-dasharray="6 95" />
    </g>
    <g transform="translate(370 294)">
      <use href="#mb-top" y="34" fill="#366ef5" filter="url(#mb-blur)" opacity=".44" />
      <use href="#mb-side" fill="url(#mb-edge)" stroke="#779efb" />
      <use href="#mb-top" fill="url(#mb-glass)" stroke="#779efb" />
      <use href="#mb-top" transform="scale(.98)" stroke="white" stroke-width="2" />
      <use href="#mb-top" y="-6" transform="scale(.75)" fill="#2768ff" filter="url(#mb-blur)" />
      <g transform="translate(0 -48)">
        <use href="#mb-side" fill="url(#mb-core)" stroke="#467cfb" />
        <use href="#mb-top" fill="#89c1ff" stroke="#d3f3ff" stroke-width="2" />
        <use href="#mb-top" transform="scale(.87)" fill="#2251ed" />
        <g fill="#bff" transform="matrix(1 .52 0 1 -117 32)">
          <rect width="17" height="4" rx="2" /><circle cx="25" cy="2" r="2" /><circle cx="33" cy="2" r="2" />
        </g>
        <g stroke="#a2d9ff" stroke-width="2" stroke-linecap="round" transform="matrix(1 -.52 0 1 84 35)">
          <path v-for="n in 8" :key="n" :d="`M${n * 4} 0v8`" />
        </g>
      </g>
      <g transform="translate(0 -100)">
        <use href="#mb-tile" />
        <use href="#mb-top" transform="scale(.87)" stroke="#dbe7ff" stroke-width="1.4" />
        <image href="/brand/model-bridge-mark-320-v2.png" x="-68" y="-68" width="136" height="136" transform="matrix(1 .16 -.3 .65 0 -2)" />
      </g>
    </g>
    <g v-for="node in nodes" :key="node.id" :transform="`translate(${node.x} ${node.y})`">
      <use href="#mb-tile" transform="scale(.5 .58)" />
      <image :href="providerIcons[node.id]" x="-25" y="-25" width="50" height="50" transform="matrix(1 .14 -.2 .8 0 -1)" />
    </g>
  </svg>
</template>

<style scoped>
.gateway-art { display: block; width: 100%; overflow: visible; pointer-events: none; }
@media (prefers-reduced-motion: no-preference) {
  .signal { animation: transmit 4s linear infinite; }
  @keyframes transmit { to { stroke-dashoffset: -101; } }
}
</style>
