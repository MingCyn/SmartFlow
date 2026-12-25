// Chatbot. Free text is answered by the LLM via /api/chat (Groq, key held server-side),
// grounded in the app's safety data, reports and live weather. Keyword intents still
// pick the mascot mood and quick links, and are the offline fallback.
// Without an AI backend (static demo, no key) replies are simulated from the same live app data.
// Safety-critical replies never contain generated text: danger is caught locally first,
// sets `critical`, and the UI renders the frozen lines from src/constants/lifeCritical.ts.
import { translate, type TKey } from '../i18n'
import { STATUS_META } from '../lib/status'
import type { Lang } from '../store/settings'
import { aiUnavailable, respond } from './client'
import { getMyReports } from './reports'
import { getSafety } from './safety'
import { getWeather, weatherLabel } from './weather'
import { planEvacuation, planFacts, type EvacPlan } from './evacuation'
import { CELL_GEOMETRY, TOWNSHIP_CENTER } from './cells'
import { getZoneGuide } from './zoneGuide'
import { floodAnchor, getFloodAreas, LEVEL_DEPTH, type FloodArea } from './floods'
import { depthLabel } from '../components/DepthPicker'
import { useGeo } from '../store/location'

export type Intent =
  | 'greeting' | 'danger' | 'report' | 'status' | 'flood' | 'roads' | 'safe'
  | 'bring' | 'contacts' | 'depth' | 'thanks' | 'fallback' | 'answer'

export interface BotReply {
  intent: Intent
  text: string
  items?: string[]
  links?: { to: string; label: string }[]
  critical?: boolean
  /** Pinned start, destination and safest route, drawn as a map under the reply. */
  route?: EvacPlan
  /** True when a scripted demo reply stands in for the AI. */
  simulated?: boolean
}

/** No AI backend on this host, as opposed to a request that failed. */
class NoAiError extends Error {}

// Order matters: danger is always checked first.
const INTENTS: [Intent, RegExp][] = [
  ['danger', /\b(trapped|stuck|drown|help me|need help|help now|emergency|sos|injur|swept|terperangkap|lemas|tolong|bantuan|kecemasan|cedera|hanyut)/i],
  // A bare greeting only, so "selamat pagi" is not read as a safe-point question.
  ['greeting', /^\s*(hi|hello|hey|hai|helo|salam|assalamualaikum|selamat (pagi|petang|malam))\s*[!.]*\s*$/i],
  ['status', /\b(status|my report|track|laporan saya|jejak)/i],
  ['report', /\b(report|photo|lapor|gambar|send a)/i],
  ['roads', /\b(road|jalan|avoid|elak|closed|tutup|drive|memandu)/i],
  ['safe', /\b(safe|shelter|evacuat|hall|route|way to|higher ground|high ground|high place|where (do|should) i go|pindah|selamat|dewan|pps|laluan|tempat tinggi|kawasan tinggi)/i],
  ['flood', /\b(flood|banjir|which (area|zone|place)s?|kawasan mana|zon mana|water level|paras air)/i],
  ['bring', /\b(bring|pack|bag|checklist|bawa|dibawa|kemas|beg)/i],
  ['contacts', /\b(contact|call|number|phone|bomba|nadma|jps|hubungi|nombor|telefon)/i],
  ['depth', /\b(deep|depth|ankle|knee|dalam|buku lali|lutut)/i],
  ['thanks', /\b(thank|thanks|tq|terima kasih)/i],
  ['greeting', /^\s*(hi|hello|hey|hai|helo|salam)\b/i],
]

export function detectIntent(text: string): Intent {
  return INTENTS.find(([, re]) => re.test(text))?.[0] ?? 'fallback'
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

/** One line per flooded area, e.g. "Riverside path, 0.5 km away: Flooded (Knee deep)". */
function floodLine(a: FloodArea, lang: Lang): string {
  const tr = (k: TKey, v?: Record<string, string | number>) => translate(lang, k, v)
  const depth = LEVEL_DEPTH[a.level]
  return `${a.name[lang]}, ${tr('flood.away', { km: a.km })}: ${tr(`flood.level.${a.level}`)}${depth ? ` (${tr(depthLabel(depth))})` : ''}`
}

/** Facts the LLM may use. It is told never to state anything outside this. */
async function buildContext(lang: Lang, extra: string[] = []): Promise<string> {
  const tr = (k: TKey, v?: Record<string, string | number>) => translate(lang, k, v)
  const [safety, reports, floods, weather] = await Promise.all([
    getSafety(),
    getMyReports(),
    getFloodAreas(),
    getWeather(useGeo.getState().position ?? TOWNSHIP_CENTER, AbortSignal.timeout(4000)).catch(() => null),
  ])
  const lines = [
    'Roads: ' + safety.roadClosures.map((r) => `${r.name} (${r.severity}, zone ${r.cellId}): ${r.reason[lang]}`).join('; '),
    'Safe points: ' + safety.safePoints.map((p) => `${p.name[lang]} (zone ${p.cellId}): ${p.note[lang]}`).join('; '),
    'Official contacts: ' + safety.contacts.map((c) => `${c.name[lang]}: ${c.phone ?? c.url}`).join('; '),
    'Go-bag checklist: ' + safety.checklist.map((c) => c[lang]).join(', '),
    'Depth options when reporting: ankle (about 10 cm), knee (about 50 cm), car door (about 90 cm).',
    reports.length
      ? "User's reports: " + reports.slice(0, 3).map((r) => `${r.id} in zone ${r.cellId}, ${r.depth}, status ${tr(STATUS_META[r.status].label)}, sent ${r.createdAt}`).join('; ')
      : 'User has not sent any reports.',
    // Live feed, rebuilt on every message. Distances are from the user, or the township centre without GPS.
    `Flooded areas right now (simulated demo data, ${new Date().toISOString()}, distances from ${floodAnchor().isUser ? "user's location" : 'township centre'}, nearest first): ` +
      (floods.length ? floods.map((a) => floodLine(a, lang)).join('; ') : 'none'),
  ]
  if (weather)
    lines.push(
      `Live weather (${useGeo.getState().position ? "user's location" : 'township'}): ${weatherLabel(weather.code, lang)}, ${Math.round(weather.tempC)} C, rain now ${weather.precipMm} mm, next 3 hours ${weather.next3hMm} mm, hourly rain chance ${weather.next.map((h) => h.chancePct + '%').join(' ')}.`,
    )
  return [...lines, ...extra].join('\n')
}

async function askLlm(history: ChatTurn[], lang: Lang, extra: string[] = []): Promise<string> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lang, history, context: await buildContext(lang, extra) }),
    signal: AbortSignal.timeout(25_000),
  })
  if (aiUnavailable(res)) throw new NoAiError()
  if (!res.ok) throw new Error(`chat ${res.status}`)
  const { text } = (await res.json()) as { text: string }
  if (!text) throw new Error('empty reply')
  return text
}

/** history: earlier turns, oldest first, not including `message`. */
export async function askBot(message: string, lang: Lang, history: ChatTurn[] = []): Promise<BotReply> {
  const local = await keywordReply(message, lang)
  // Danger never goes to the model: the frozen safety lines are the whole answer.
  if (local.critical) return local
  try {
    const extra = local.route ? [planFacts(local.route)] : []
    const text = await askLlm([...history, { role: 'user', content: message }], lang, extra)
    // Prose replaces the canned text; keep the quick links, the route map and the go-bag list.
    return {
      intent: local.intent === 'fallback' ? 'answer' : local.intent,
      text,
      links: local.links,
      route: local.route,
      // The flood list stays too, so the live areas show exactly as the map has them.
      items: local.intent === 'bring' || local.intent === 'flood' ? local.items : undefined,
    }
  } catch (e) {
    return e instanceof NoAiError ? simulateReply(message, lang, local) : local
  }
}

/** Scripted demo reply: app data only, after a short pause so Titis visibly thinks. */
async function simulateReply(message: string, lang: Lang, local: BotReply): Promise<BotReply> {
  const tr = (k: TKey, v?: Record<string, string | number>) => translate(lang, k, v)
  let reply = local
  if (local.intent === 'fallback') {
    const id = message.match(/\bzone?\s*([a-z]\d+)\b/i)?.[1].toUpperCase()
    if (id && CELL_GEOMETRY.some((c) => c.id === id)) {
      const guide = await getZoneGuide(id, lang)
      reply = {
        intent: 'answer',
        text: `${tr('guide.title', { zone: tr('zone', { id }) })}: ${tr(`guide.level.${guide.level}`)}.`,
        items: guide.steps,
        links: [{ to: `/advice?cell=${id}`, label: tr('nav.advice') }],
      }
    } else if (/\b(weather|rain|raining|storm|forecast|cuaca|hujan|ribut|ramalan)\b/i.test(message)) {
      const w = await getWeather(useGeo.getState().position ?? TOWNSHIP_CENTER, AbortSignal.timeout(4000)).catch(() => null)
      reply = {
        intent: 'answer',
        text: w ? tr('bot.weather', { label: weatherLabel(w.code, lang), temp: Math.round(w.tempC), mm: w.next3hMm }) : tr('bot.weatherNone'),
      }
    } else {
      reply = { ...local, text: tr('bot.simFallback') }
    }
  }
  return respond({ ...reply, simulated: true }, 900)
}

async function keywordReply(message: string, lang: Lang): Promise<BotReply> {
  const tr = (k: TKey, v?: Record<string, string | number>) => translate(lang, k, v)
  const intent = detectIntent(message)
  const adviceLink = { to: '/advice', label: tr('nav.advice') }
  let reply: BotReply

  switch (intent) {
    case 'danger':
      reply = { intent, text: tr('bot.danger'), critical: true }
      break
    case 'report':
      reply = { intent, text: tr('bot.report'), links: [{ to: '/report', label: tr('chip.report') }] }
      break
    case 'status': {
      const [latest] = await getMyReports()
      reply = latest
        ? {
            intent,
            text: tr('bot.status', { id: latest.id, zone: tr('zone', { id: latest.cellId }), status: tr(STATUS_META[latest.status].label) }),
            links: [{ to: '/status', label: tr('nav.status') }],
          }
        : { intent, text: tr('bot.statusNone'), links: [{ to: '/report', label: tr('chip.report') }] }
      break
    }
    case 'flood': {
      const floods = (await getFloodAreas()).filter((a) => a.level !== 'watch')
      reply = floods.length
        ? { intent, text: tr('bot.floods'), items: floods.slice(0, 6).map((a) => floodLine(a, lang)), links: [{ to: '/ops', label: tr('flood.showMap') }, adviceLink] }
        : { intent, text: tr('bot.floodsNone'), links: [{ to: '/report', label: tr('chip.report') }] }
      break
    }
    case 'roads': {
      const { roadClosures } = await getSafety()
      reply = {
        intent,
        text: tr('bot.roads'),
        items: roadClosures.map((r) => `${r.name} (${tr(r.severity === 'closed' ? 'advice.closed' : 'advice.avoid')}): ${r.reason[lang]}`),
        links: [adviceLink],
      }
      break
    }
    case 'safe': {
      const safety = await getSafety()
      const route = await planEvacuation(safety, lang).catch(() => null)
      reply = route
        ? {
            intent,
            text: tr(route.dest.kind === 'shelter' ? 'bot.routeShelter' : route.flat ? 'bot.routeFlat' : 'bot.routeHigh', {
              place: route.dest.name || tr('route.highGround'),
              km: route.distanceKm,
              min: route.walkMin,
              m: route.gainM ?? '?',
            }),
            route,
            links: [adviceLink],
          }
        : { intent, text: tr('bot.safe'), items: safety.safePoints.map((s) => `${s.name[lang]}, ${tr('zone', { id: s.cellId })}. ${s.note[lang]}`), links: [adviceLink] }
      break
    }
    case 'bring': {
      const { checklist } = await getSafety()
      reply = { intent, text: tr('bot.bring'), items: checklist.slice(0, 6).map((c) => c[lang]), links: [adviceLink] }
      break
    }
    case 'contacts': {
      const { contacts } = await getSafety()
      reply = { intent, text: tr('bot.contacts'), items: contacts.map((c) => `${c.name[lang]}: ${c.phone ?? c.url}`), links: [adviceLink] }
      break
    }
    case 'depth':
      reply = { intent, text: tr('bot.depth'), links: [{ to: '/report', label: tr('chip.report') }] }
      break
    case 'thanks':
      reply = { intent, text: tr('bot.thanks') }
      break
    case 'greeting':
      reply = { intent, text: tr('bot.greeting') }
      break
    default:
      reply = { intent: 'fallback', text: tr('bot.fallback') }
  }
  return respond(reply, 0)
}
