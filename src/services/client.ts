// Thin mock transport. Swap these helpers for fetch() calls when a real API exists.

const LATENCY_MS = 150

export function respond<T>(data: T, latency = LATENCY_MS): Promise<T> {
  // structuredClone so callers can never mutate the mock "database".
  return new Promise((resolve) => setTimeout(() => resolve(structuredClone(data)), latency))
}

/**
 * True when a reply from an /api AI route means no AI backend exists here: a static host
 * without the route (404, 405) or no GROQ_API_KEY (503). Callers then simulate the answer.
 */
export function aiUnavailable(res: Response): boolean {
  return res.status === 404 || res.status === 405 || res.status === 503
}

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export function writeLocal<T>(key: string, value: T) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage full or blocked: the demo keeps working in memory for this session.
  }
}
