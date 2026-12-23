<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ ariaLabel?: string; checked?: boolean; modelValue?: boolean; disabled?: boolean }>()
const emit = defineEmits<{
  (e: 'update:checked', v: boolean): void
  (e: 'update:modelValue', v: boolean): void
}>()

const current = computed(() => props.checked ?? props.modelValue ?? false)

function toggle() {
  if (props.disabled) return
  emit('update:checked', !current.value)
  emit('update:modelValue', !current.value)
}
</script>

<template>
  <label class="inline-flex cursor-pointer items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
    <input type="checkbox" class="h-4 w-4 shrink-0 cursor-pointer disabled:cursor-not-allowed" :aria-label="ariaLabel" :checked="current" :disabled="disabled" @change="toggle" />
    <slot />
  </label>
</template>
