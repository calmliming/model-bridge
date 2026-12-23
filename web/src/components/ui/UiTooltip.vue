<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue'

const props = defineProps<{ placement?: 'top' | 'left'; trigger?: 'hover' }>()
const show = ref(false)
const triggerRef = ref<HTMLElement | null>(null)
const tooltip = ref<HTMLElement | null>(null)

async function open() {
  show.value = true
  await nextTick()
  const anchor = triggerRef.value?.getBoundingClientRect()
  const tip = tooltip.value
  if (!anchor || !tip || !show.value) return
  const { width, height } = tip.getBoundingClientRect()
  const placeLeft = props.placement === 'left' && anchor.left >= width + 16
  const x = placeLeft ? anchor.left - width - 8 : anchor.left + (anchor.width - width) / 2
  const y = placeLeft ? anchor.top + (anchor.height - height) / 2
    : anchor.top >= height + 16 ? anchor.top - height - 8 : anchor.bottom + 8
  tip.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + 'px'
  tip.style.top = Math.max(8, Math.min(y, window.innerHeight - height - 8)) + 'px'
  window.addEventListener('scroll', close, true)
  window.addEventListener('resize', close)
}
function close() {
  show.value = false
  window.removeEventListener('scroll', close, true)
  window.removeEventListener('resize', close)
}

onBeforeUnmount(close)
</script>

<template>
  <span ref="triggerRef" class="inline-flex" @mouseenter="open" @mouseleave="close" @focusin="open" @focusout="close" @keydown.esc="close">
    <slot name="trigger" />
  </span>
  <Teleport to="body">
    <Transition
      enter-active-class="transition ease-out duration-150"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition ease-in duration-100"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="show"
        ref="tooltip" role="tooltip"
        class="pointer-events-none fixed z-[100001] max-w-[min(20rem,calc(100vw-1rem))] break-words whitespace-pre-line rounded-lg bg-gray-900 px-2.5 py-1.5 text-xs leading-snug text-white shadow-lg dark:bg-dark-700"
      >
        <slot />
      </div>
    </Transition>
  </Teleport>
</template>
