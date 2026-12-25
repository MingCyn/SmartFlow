// AI layer. Photo depth goes to /api/flood-photo (Groq vision, key held server-side).
// Without an AI backend (static demo, no key) the suggestion is simulated and labelled so.
// Nothing here can change the life-critical lines in src/constants/lifeCritical.ts.
import type { Lang } from '../store/settings'
import type { Depth } from '../types'
import { aiUnavailable, respond } from './client'

export interface DepthSuggestion {
  /** null when the model sees no flood water. */
  depth: Depth | null
  confidence: number
  summary: string
  /** True when no AI looked at the photo. The UI must say so. */
  simulated?: boolean
}

const SIMULATED: { depth: Depth; confidence: number }[] = [
  { depth: 'ankle', confidence: 0.81 },
  { depth: 'knee', confidence: 0.87 },
  { depth: 'car-door', confidence: 0.84 },
]

/** Demo stand-in: the same photo always gives the same result, but its content is not read. */
function simulateDepth(image: string): Promise<DepthSuggestion> {
  let hash = 0
  for (let i = 0; i < image.length; i += 97) hash = (hash * 31 + image.charCodeAt(i)) >>> 0
  return respond({ ...SIMULATED[hash % SIMULATED.length], summary: '', simulated: true }, 1600)
}

/** Shrinks the photo to a JPEG data URL so uploads stay small on mobile data. */
async function toDataUrl(photo: File, maxSide = 1280): Promise<string> {
  const bitmap = await createImageBitmap(photo)
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  return canvas.toDataURL('image/jpeg', 0.82)
}

/** Asks the vision model how deep the flood water in the photo is. Throws on failure. */
export async function suggestDepth(photo: File, lang: Lang): Promise<DepthSuggestion> {
  const image = await toDataUrl(photo)
  const res = await fetch('/api/flood-photo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, lang }),
  })
  if (aiUnavailable(res)) return simulateDepth(image)
  if (!res.ok) throw new Error(`flood-photo ${res.status}`)
  return (await res.json()) as DepthSuggestion
}
