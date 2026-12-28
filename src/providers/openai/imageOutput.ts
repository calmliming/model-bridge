import { createHash } from 'node:crypto'

type Row = Record<string, unknown>
const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''

/** The presence of base64 alone does not prove the image is finished. */
export function isFinalImage(item: Row): boolean {
  const status = text(item.status).toLowerCase()
  return (!status || ['completed', 'succeeded', 'success', 'done'].includes(status)) &&
    !Object.hasOwn(item, 'partial_image_b64') && !Object.hasOwn(item, 'partial_image_index') &&
    !text(item.type).toLowerCase().includes('partial_image')
}

/** Stable across output_item.done and the repeated response.completed snapshot. */
export function finalImageResult(value: unknown, allowUrl = false) {
  if (!value || typeof value !== 'object') return null
  const item = value as Row
  if (item.type !== 'image_generation_call' || !isFinalImage(item)) return null
  const result = text(item.result) || text(item.b64_json) || (allowUrl ? text(item.url) : '')
  return result ? { result, id: text(item.id) || text(item.call_id) || undefined } : null
}

export function imageOutputKey(image: { id?: string; result: string }): string {
  return image.id ? `id:${image.id}` : `data:${createHash('sha256').update(image.result).digest('hex')}`
}
