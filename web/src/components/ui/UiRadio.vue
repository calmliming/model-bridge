<script setup lang="ts">
import { computed, inject } from 'vue'

const props = defineProps<{ value: string | number }>()

const group = inject<{ name: string; current: { value: string | number | undefined }; select: (v: string | number) => void }>(
  'uiRadioGroup',
)

const active = computed(() => group?.current.value === props.value)
</script>

<template>
  <label class="inline-flex cursor-pointer items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
    <input type="radio" class="h-4 w-4" :checked="active" :name="group?.name" :value="value" @change="group?.select(value)" />
    <slot />
  </label>
</template>
