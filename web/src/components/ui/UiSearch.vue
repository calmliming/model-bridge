<script setup lang="ts">
const query = defineModel<string>({ required: true })
defineProps<{ label: string; placeholder: string }>()
</script>

<template>
  <label class="relative block min-w-0">
    <svg class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" />
    </svg>
    <input v-model="query" type="search" :aria-label="label" :placeholder="placeholder" class="input pl-9" />
  </label>
</template>
