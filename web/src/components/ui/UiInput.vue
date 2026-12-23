<script setup lang="ts">
import { computed, ref } from 'vue'
import { useFieldContext } from './fieldContext'

defineOptions({ inheritAttrs: false })
const passwordVisible = ref(false)

const props = withDefaults(
  defineProps<{
    id?: string
    name?: string
    value?: string | null
    modelValue?: string | null
    type?: 'text' | 'textarea' | 'password'
    placeholder?: string
    autocomplete?: string
    ariaLabel?: string
    ariaDescribedby?: string
    required?: boolean
    disabled?: boolean
    readonly?: boolean
    error?: boolean
    rows?: number
    autosize?: { minRows?: number; maxRows?: number } | boolean
  }>(),
  {
    type: 'text',
    rows: 3,
  },
)

const field = useFieldContext()
const resolvedId = computed(() => props.id ?? field?.id)
const invalid = computed(() => props.error || field?.invalid.value || false)
const describedBy = computed(() => props.ariaDescribedby ?? field?.descriptionId.value)

const emit = defineEmits<{
  (e: 'update:value', value: string): void
  (e: 'update:modelValue', value: string): void
  (e: 'keyup', ev: KeyboardEvent): void
}>()

// Support both v-model:value and standard v-model.
const current = computed(() => props.value ?? props.modelValue ?? '')

function onInput(e: Event) {
  const v = (e.target as HTMLInputElement | HTMLTextAreaElement).value
  emit('update:value', v)
  emit('update:modelValue', v)
}

const minRows = computed(() =>
  typeof props.autosize === 'object' ? (props.autosize.minRows ?? props.rows) : props.rows,
)
</script>

<template>
  <textarea
    v-if="type === 'textarea'"
    v-bind="$attrs"
    class="input resize-y"
    :class="invalid && 'input-error'"
    :id="resolvedId"
    :name="name"
    :value="current"
    :placeholder="placeholder"
    :autocomplete="autocomplete"
    :aria-label="ariaLabel"
    :aria-describedby="describedBy"
    :aria-invalid="invalid || undefined"
    :required="required"
    :disabled="disabled"
    :readonly="readonly"
    :rows="minRows"
    @input="onInput"
  />
  <div v-else-if="type === 'password'" class="relative min-w-0">
    <input v-bind="$attrs" class="input !pr-11" :class="invalid && 'input-error'" :id="resolvedId" :name="name"
      :type="passwordVisible ? 'text' : 'password'" :value="current" :placeholder="placeholder" :autocomplete="autocomplete"
      :aria-label="ariaLabel" :aria-describedby="describedBy" :aria-invalid="invalid || undefined"
      :required="required" :disabled="disabled" :readonly="readonly" @input="onInput" @keyup="emit('keyup', $event)" />
    <button type="button" class="absolute inset-y-0 right-1 grid w-9 place-items-center rounded-lg text-gray-500 hover:text-primary-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
      :disabled="disabled" :aria-label="passwordVisible ? '隐藏密码' : '显示密码'" :aria-pressed="passwordVisible" @click="passwordVisible = !passwordVisible">
      <svg class="h-[18px] w-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-if="passwordVisible" d="M3 3l18 18M9.5 5.35A10 10 0 0112 5c6 0 10 7 10 7a19 19 0 01-3 3.7M6 7C3.5 9 2 12 2 12s4 7 10 7c1.85 0 3.54-.68 5-1.65M10 10a3 3 0 004 4" />
        <path v-else d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM15 12a3 3 0 11-6 0 3 3 0 016 0Z" />
      </svg>
    </button>
  </div>
  <input
    v-else
    v-bind="$attrs"
    class="input"
    :class="invalid && 'input-error'"
    :id="resolvedId"
    :name="name"
    :type="type"
    :value="current"
    :placeholder="placeholder"
    :autocomplete="autocomplete"
    :aria-label="ariaLabel"
    :aria-describedby="describedBy"
    :aria-invalid="invalid || undefined"
    :required="required"
    :disabled="disabled"
    :readonly="readonly"
    @input="onInput"
    @keyup="emit('keyup', $event)"
  />
</template>
