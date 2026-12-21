import { watchJSMpeg } from "./jsmpeg"
import { version } from "../package.json"
import { createMediaProbe, mediaFingerprint, type MediaSnapshot } from "./media-detection"
import { createReportEncryptor, REPORT_TYPE, type ReportPublicKey, type ReportType } from "./report-encryption"
import { REPORT_PUBLIC_KEY } from "./report-public-key"

export { REPORT_PUBLIC_KEY }
export type { ReportPublicKey } from "./report-encryption"

export const SDK_VERSION = version
const DEFAULT_API_BASE = "https://checker.citv.cn/api/v2"
const VISITOR_KEY = "taskhub:visitor_id:v1"
const INSTANCE_KEY = "__taskhubAnalyticsV1__"
const RETRY_DELAYS = [1000, 3000, 10000]
const HEARTBEAT_INTERVAL_MS = 3 * 60 * 1000
const MEDIA_DWELL_MS = 10000
const MEDIA_SCAN_MS = 2000
const REPORTS_PATH = "/analytics/reports"
type EventType = typeof REPORT_TYPE.pageView | typeof REPORT_TYPE.mediaDetection

export interface AnalyticsInitOptions {
  appid: string
  apiBase?: string
  reportPublicKey?: ReportPublicKey
  debug?: boolean
}
export interface HeartbeatRequest {
  appid: string
  page_url: string
  visitor_id: string
}
export interface PageViewRequest extends HeartbeatRequest {
  event_type: "page_view"
  event_id: string
  occurred_at: string
  sdk_version: string
}
interface MediaDetectionRequest extends HeartbeatRequest, MediaSnapshot {
  event_type: "media_detection"
  event_id: string
  occurred_at: string
  sdk_version: string
}
export interface Analytics {
  init(options: AnalyticsInitOptions): void
  destroy(): void
}
type Browser = Window & { [INSTANCE_KEY]?: { destroy(): void } }
const browser = typeof window === "undefined" ? null : window as Browser
// Capture synchronously: currentScript is unavailable after this entry returns.
const script = browser?.document.currentScript
const scriptReportKey = script?.getAttribute("data-report-public-key")
const autoOptions = script ? {
  appid: script.getAttribute("data-appid") || "",
  apiBase: script.getAttribute("data-api-base") || undefined,
  debug: script.getAttribute("data-debug") === "true",
} : null

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length
}
function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(value)
}
function uuid(w: Window): string {
  if (typeof w.crypto.randomUUID === "function") return w.crypto.randomUUID()
  const bytes = w.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
let memoryVisitor = ""
function visitorId(w: Window): string {
  for (const key of ["localStorage", "sessionStorage"] as const) {
    try {
      const storage = w[key]
      const stored = storage.getItem(VISITOR_KEY)
      if (stored && isUuid(stored)) return memoryVisitor = stored
      if (!memoryVisitor) memoryVisitor = uuid(w)
      storage.setItem(VISITOR_KEY, memoryVisitor)
      return memoryVisitor
    } catch { /* Storage may be blocked or full. */ }
  }
  return memoryVisitor ||= uuid(w)
}

export function init(options: AnalyticsInitOptions): void {
  if (!browser || browser[INSTANCE_KEY]) return
  const w = browser
  const log = (...args: unknown[]) => {
    if (options?.debug) {
      try { console.debug("[TaskHub Analytics]", ...args) } catch { /* Stay silent. */ }
    }
  }
  try {
    const appid = options?.appid
    if (typeof appid !== "string" || !appid.trim() || byteLength(appid) > 64) {
      log("Invalid appid: expected a non-empty string of at most 64 UTF-8 bytes")
      return
    }
    const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "")
    if (new URL(apiBase).protocol !== "https:") { log("Invalid apiBase"); return }
    const configuredKey = options.reportPublicKey ?? (options === autoOptions && scriptReportKey ? JSON.parse(scriptReportKey) : undefined)
    const reportKey = configuredKey ?? (apiBase === DEFAULT_API_BASE ? REPORT_PUBLIC_KEY : undefined)
    if (!reportKey) { log("Missing report public key"); return }
    const encryptReport = createReportEncryptor(w, reportKey)
    const visitor = visitorId(w)
    let destroyed = false
    let paused = false
    let observedUrl = ""
    let heartbeatTimer: number | undefined
    let heartbeatBusy = false
    let heartbeatPending = false
    let lastHeartbeat = 0
    let mediaTimer: number | undefined
    let mediaDelay = MEDIA_DWELL_MS
    let mediaDue = 0
    let mediaProbe: ReturnType<typeof createMediaProbe> | undefined
    let lastMediaFingerprints = new Set<string>()
    const timers = new Set<number>()
    const controllers = new Set<AbortController>()
    const removers: Array<() => void> = []
    const jsmpeg = watchJSMpeg(w)
    removers.push(jsmpeg.destroy)
    const later = (callback: () => void, delay: number): number => {
      const id = w.setTimeout(() => { timers.delete(id); callback() }, delay)
      timers.add(id)
      return id
    }
    const cancelTimer = (id: number) => {
      w.clearTimeout(id)
      timers.delete(id)
    }
    const clearHeartbeat = () => {
      if (heartbeatTimer !== undefined) {
        cancelTimer(heartbeatTimer)
        heartbeatTimer = undefined
      }
    }
    const validUrl = (href: string): boolean => {
      try {
        if (/^https?:$/.test(new URL(href).protocol) && byteLength(href) <= 2048) return true
      } catch { /* Skip unsupported URLs. */ }
      log("Skipped invalid or oversized page_url", href)
      return false
    }
    const prepareReport = async (type: ReportType, event: object): Promise<string | undefined> => {
      try { return await encryptReport(type, event) }
      catch { log("Report encryption failed"); return undefined }
    }
    const postReport = async (body: string): Promise<{ retry: boolean }> => {
      const controller = new AbortController()
      controllers.add(controller)
      const timeout = later(() => controller.abort(), 8000)
      try {
        const response = await w.fetch(apiBase + REPORTS_PATH, {
          method: "POST", mode: "cors", credentials: "omit", cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body, signal: controller.signal,
        })
        const data = await response.json().catch(() => null)
        if (response.status === 202 && data?.accepted === true) return { retry: false }
        log("Unexpected report response", response.status)
        return { retry: response.status >= 500 && response.status <= 599 }
      } catch {
        log("Report request failed")
        return { retry: true }
      } finally {
        cancelTimer(timeout)
        controllers.delete(controller)
      }
    }
    const sendWithRetry = async (body: string, attempt = 0): Promise<void> => {
      if (destroyed) return
      const result = await postReport(body)
      if (!destroyed && result.retry && attempt < RETRY_DELAYS.length) {
        later(() => { void sendWithRetry(body, attempt + 1).catch(log) }, RETRY_DELAYS[attempt])
      }
    }
    const sendEvent = async (type: EventType, payload: PageViewRequest | MediaDetectionRequest): Promise<void> => {
      const body = await prepareReport(type, payload)
      if (body) await sendWithRetry(body)
    }
    const stopMediaTimer = () => {
      if (mediaTimer === undefined) return
      mediaDelay = Math.max(0, mediaDue - Date.now())
      cancelTimer(mediaTimer)
      mediaTimer = undefined
    }
    const scheduleMedia = () => {
      if (!mediaProbe || destroyed || paused || mediaTimer !== undefined) return
      if (w.document.visibilityState === "hidden") return
      mediaDue = Date.now() + mediaDelay
      mediaTimer = later(() => {
        mediaTimer = undefined
        const href = observedUrl
        if (!mediaProbe || href !== w.location.href || destroyed || paused) return
        try {
          if (w.document.visibilityState === "hidden") return
          const snapshots = mediaProbe()
          const occurredAt = new Date().toISOString()
          const fingerprints = new Set<string>()
          for (const snapshot of snapshots) {
            const fingerprint = mediaFingerprint(snapshot)
            if (fingerprints.has(fingerprint)) continue
            fingerprints.add(fingerprint)
            if (lastMediaFingerprints.has(fingerprint)) continue
            const payload: MediaDetectionRequest = {
              ...snapshot, appid, page_url: href, visitor_id: visitor, event_type: "media_detection",
              event_id: uuid(w), occurred_at: occurredAt, sdk_version: SDK_VERSION,
            }
            void sendEvent(REPORT_TYPE.mediaDetection, payload).catch(log)
          }
          lastMediaFingerprints = fingerprints
        } catch (error) {
          log("Media detection failed", error)
        } finally {
          mediaDelay = MEDIA_SCAN_MS
          scheduleMedia()
        }
      }, mediaDelay)
    }
    const scheduleHeartbeat = () => {
      clearHeartbeat()
      if (!destroyed && !paused) {
        heartbeatTimer = later(() => { heartbeatTimer = undefined; requestHeartbeat() }, Math.max(0, HEARTBEAT_INTERVAL_MS - (Date.now() - lastHeartbeat)))
      }
    }
    const sendHeartbeat = async (): Promise<void> => {
      heartbeatBusy = true
      heartbeatPending = false
      lastHeartbeat = Date.now()
      try {
        const href = w.location.href
        if (validUrl(href)) {
          const body = await prepareReport(REPORT_TYPE.heartbeat, {
            appid, page_url: href, visitor_id: visitor, sent_at: new Date(lastHeartbeat).toISOString(),
          })
          if (body && !destroyed && !paused && href === w.location.href) await postReport(body)
        }
      } finally {
        heartbeatBusy = false
        if (!destroyed && !paused && heartbeatPending) requestHeartbeat()
        else scheduleHeartbeat()
      }
    }
    function requestHeartbeat(): void {
      if (destroyed || paused) return
      clearHeartbeat()
      if (heartbeatBusy) { heartbeatPending = true; return }
      void sendHeartbeat().catch(log)
    }
    const observe = (): boolean => {
      if (destroyed) return false
      const href = w.location.href
      if (href === observedUrl) return false
      const routeStart = observedUrl ? (w.performance?.timeOrigin ?? 0) + (w.performance?.now() ?? 0) : 0
      observedUrl = href
      stopMediaTimer()
      mediaProbe = undefined
      lastMediaFingerprints.clear()
      if (validUrl(href)) {
        const payload: PageViewRequest = {
          appid, page_url: href, visitor_id: visitor, event_type: "page_view",
          event_id: uuid(w), occurred_at: new Date().toISOString(), sdk_version: SDK_VERSION,
        }
        void sendEvent(REPORT_TYPE.pageView, payload).catch(log)
        mediaProbe = createMediaProbe(w, routeStart, jsmpeg, appid)
        mediaDelay = MEDIA_DWELL_MS
        scheduleMedia()
      }
      requestHeartbeat()
      return true
    }
    const safeObserve = () => { try { observe() } catch (error) { log(error) } }
    for (const method of ["pushState", "replaceState"] as const) {
      const original = w.history[method]
      const wrapped: History[typeof method] = function (this: History, ...args: Parameters<History[typeof method]>) {
        const result = original.apply(this, args)
        safeObserve()
        return result
      }
      w.history[method] = wrapped
      removers.push(() => { if (w.history[method] === wrapped) w.history[method] = original })
    }
    const listen = (target: Window | Document, name: string, callback: () => void) => {
      const safe = () => { try { callback() } catch (error) { log(error) } }
      target.addEventListener(name, safe)
      removers.push(() => target.removeEventListener(name, safe))
    }
    listen(w, "popstate", safeObserve)
    listen(w, "hashchange", safeObserve)
    listen(w, "pagehide", () => {
      paused = true
      heartbeatPending = false
      clearHeartbeat()
      stopMediaTimer()
    })
    const resume = () => {
      paused = false
      if (!observe()) requestHeartbeat()
      scheduleMedia()
    }
    listen(w, "pageshow", resume)
    listen(w.document, "visibilitychange", () => {
      if (w.document.visibilityState === "visible") resume()
      else stopMediaTimer()
    })
    const instance = {
      destroy() {
        destroyed = true
        for (const id of timers) w.clearTimeout(id)
        timers.clear()
        for (const controller of controllers) controller.abort()
        for (const remove of removers) remove()
        if (w[INSTANCE_KEY] === instance) delete w[INSTANCE_KEY]
      },
    }
    w[INSTANCE_KEY] = instance
    safeObserve()
  } catch (error) { log("Initialization failed", error) }
}
export function destroy(): void { browser?.[INSTANCE_KEY]?.destroy() }
export const analytics: Analytics = Object.freeze({ init, destroy })
export default analytics
if (autoOptions) init(autoOptions)
