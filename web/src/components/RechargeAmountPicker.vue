<script setup lang="ts">
import { RECHARGE_PRESETS } from '../billing'
defineProps<{ modelValue: number }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: number): void }>()
</script>

<template>
  <fieldset class="recharge-presets">
    <legend>选择到账额度</legend>
    <div class="recharge-options">
      <label v-for="amount in RECHARGE_PRESETS" :key="amount" :class="{ selected: modelValue === amount }">
        <input type="radio" name="recharge-preset" :value="amount" :checked="modelValue === amount" @change="emit('update:modelValue', amount)" />
        <strong>${{ amount }}</strong><span>USD 额度</span>
      </label>
    </div>
    <p>一次充值，按实际调用用量扣费；也可在下方输入自定义金额。</p>
  </fieldset>
</template>

<style scoped>
legend { font-size: 13px; font-weight: 600; color: #111318; margin-bottom: 10px; }
.recharge-options { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
label { display: flex; position: relative; flex-direction: column; gap: 3px; padding: 14px 12px; border: 1px solid #e2e4de; background: #fff; border-radius: 10px; cursor: pointer; transition: background-color 160ms cubic-bezier(0.22, 1, 0.36, 1), border-color 160ms cubic-bezier(0.22, 1, 0.36, 1); }
label:hover { border-color: #9fa5af; }
label.selected { border-color: #111318; background: #f7f7f5; box-shadow: inset 0 0 0 1px #111318; }
input { position: absolute; opacity: 0; width: 1px; height: 1px; }
label:focus-within { outline: 2px solid #1f4fe0; outline-offset: 2px; }
strong { font-size: 21px; font-weight: 700; letter-spacing: -0.02em; color: #111318; font-variant-numeric: tabular-nums; }
span, p { font-size: 12px; color: #636a75; }
p { margin: 12px 0 20px; line-height: 1.7; }
.dark legend, .dark strong { color: #f7f7f5; }
.dark label { border-color: #272c35; background: #181b22; }
.dark label.selected { border-color: #f7f7f5; background: #111318; box-shadow: inset 0 0 0 1px #f7f7f5; }
.dark span, .dark p { color: #8b919c; }
@media (max-width: 360px) { .recharge-options { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (prefers-reduced-motion: reduce) { label { transition: none; } }
</style>
