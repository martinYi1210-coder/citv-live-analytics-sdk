import type { watchJSMpeg } from "./jsmpeg"
import { readLessonSchedule, type LessonSchedule } from "./lesson-schedule"

type MediaType = "live" | "vod" | "unknown"
type Protocol = "http-flv" | "ws-flv" | "hls" | "mp4" | "dash" | "webrtc" | "unknown"

interface MediaItem extends LessonSchedule {
  media_type: MediaType
  protocol: Protocol
  player: string
  play_url: string | null
  detect_method: "video_dom" | "video_src" | "player_api" | "performance"
  confidence: "high" | "medium" | "low"
  is_playing: boolean | null
  is_primary: boolean | null
  width?: number
  height?: number
}

export interface MediaSnapshot {
  has_video: boolean
  has_live: boolean
  is_meaningful: boolean
  media_list: MediaItem[]
}

interface VideoJsPlayer {
  el(): Element
  currentSrc(): string
}

interface PlayerRegistry {
  getPlayers?(): Record<string, VideoJsPlayer | null>
}

const encoder = new TextEncoder()

function mediaUrl(value: string, base?: string): URL | null {
  if (!value) return null
  try {
    const url = new URL(value, base)
    if (!/^(https?|wss?|webrtc):$/.test(url.protocol) || !url.hostname || url.username || url.password) return null
    return encoder.encode(url.href).length <= 2048 ? url : null
  } catch {
    return null
  }
}

function protocolOf(url: URL | null): Protocol {
  if (!url) return "unknown"
  if (url.protocol === "webrtc:") return "webrtc"
  if (/\.m3u8$/i.test(url.pathname)) return "hls"
  if (/\.mpd$/i.test(url.pathname)) return "dash"
  if (/\.mp4$/i.test(url.pathname)) return "mp4"
  if (/\.flv$/i.test(url.pathname)) return /^wss?:$/.test(url.protocol) ? "ws-flv" : "http-flv"
  return "unknown"
}

function accessibleRoots(document: Document): Set<Document | ShadowRoot> {
  const roots = new Set<Document | ShadowRoot>([document])
  for (const root of roots) {
    if (roots.size >= 32) break
    const owner = root.ownerDocument ?? document
    const walker = owner.createTreeWalker(root, 1 /* SHOW_ELEMENT */)
    for (let element = walker.nextNode() as Element | null; element; element = walker.nextNode() as Element | null) {
      if (element.shadowRoot) roots.add(element.shadowRoot)
      if (element.localName === "iframe") {
        const inner = (element as HTMLIFrameElement).contentDocument
        if (inner) roots.add(inner)
      }
      if (roots.size >= 32) break
    }
  }
  return roots
}

interface PlayerSource {
  player: string
  url: string
  live?: boolean
  protocol?: Protocol
}

interface ExposedPlayer {
  media?: HTMLVideoElement
  url?: string
  latestLevelDetails?: { live?: boolean }
  _mediaElement?: HTMLVideoElement
  _mediaDataSource?: { type?: string, url?: string, isLive?: boolean }
}

function playerSources(w: Window & { videojs?: PlayerRegistry, TCPlayer?: PlayerRegistry }): Map<HTMLVideoElement, PlayerSource> {
  const sources = new Map<HTMLVideoElement, PlayerSource>()
  // TCPlayer can share Video.js's registry. Prefer its more specific identity.
  for (const name of ["TCPlayer", "videojs"] as const) {
    try {
      const players = w[name]?.getPlayers?.() ?? {}
      for (const player of Object.values(players)) {
        try {
          const video = player?.el()?.querySelector("video")
          if (!video || !player || sources.has(video)) continue
          const url = player.currentSrc()
          if (name === "TCPlayer" && !mediaUrl(url, video.baseURI)) continue
          sources.set(video, { player: name === "TCPlayer" ? "tcplayer" : "video.js", url })
        } catch { /* A player may have been disposed. */ }
      }
    } catch { /* A third-party registry may be inaccessible. */ }
  }

  // Only use exposed instances bound to the exact video. Never invoke window getters.
  for (const name of ["hls", "hlsPlayer", "flvPlayer", "player"]) {
    try {
      const instance: ExposedPlayer | undefined = Object.getOwnPropertyDescriptor(w, name)?.value
      if (!instance || typeof instance !== "object") continue
      if (instance.media && typeof instance.url === "string" && "latestLevelDetails" in instance) {
        sources.set(instance.media, {
          player: "hls.js", url: instance.url, protocol: "hls", live: instance.latestLevelDetails?.live,
        })
      }
      // flv.js stores the original URL even while the HTTP request is still open.
      const config = instance._mediaDataSource
      if (instance._mediaElement && config?.type === "flv" && typeof config.url === "string") {
        sources.set(instance._mediaElement, {
          player: "flv.js", url: config.url, live: config.isLive,
          protocol: /^wss?:/i.test(config.url) ? "ws-flv" : "http-flv",
        })
      }
    } catch { /* Ignore unsupported player versions and fall back to the video element. */ }
  }
  return sources
}

interface PlaybackWindow {
  source: string
  start: number
  end: number
  moving: boolean
}

function readVideo(video: HTMLVideoElement, playerSource: PlayerSource | undefined, history: WeakMap<HTMLVideoElement, PlaybackWindow>): MediaItem {
  const domSource = video.srcObject ? "" : video.currentSrc || video.src
    || video.querySelector<HTMLSourceElement>("source[src]:only-of-type")?.src || ""
  const directUrl = mediaUrl(domSource, video.baseURI)
  const apiUrl = mediaUrl(playerSource?.url ?? "", video.baseURI)
  const player = video.srcObject || (directUrl && apiUrl && directUrl.href !== apiUrl.href) ? undefined : playerSource
  const url = directUrl ?? (player ? apiUrl : null)
  const protocol = player?.protocol ?? protocolOf(url)
  const source = url?.href ?? domSource
  let moving = false
  // An advancing seekable window adds evidence beyond duration or an extension alone.
  const ranges = video.seekable
  if (!video.ended && ranges.length > 0 && (video.duration === Infinity || protocol === "hls" || protocol === "dash")) {
    const start = ranges.start(0)
    const end = ranges.end(ranges.length - 1)
    const previous = history.get(video)
    if (previous?.source === source && start >= previous.start && end >= previous.end) {
      moving = previous.moving || (start > previous.start + 0.25 && end > previous.end + 0.25)
    }
    history.set(video, { source, start, end, moving })
  } else {
    history.delete(video)
  }
  const vod = protocol === "mp4" && Number.isFinite(video.duration) && video.duration > 0 && !video.srcObject
  const explicit = typeof player?.live === "boolean"
  let type: MediaType = moving ? "live" : vod ? "vod" : "unknown"
  if (explicit) type = player?.live ? "live" : "vod"
  return {
    media_type: type,
    protocol,
    player: player?.player ?? "html5",
    play_url: url?.href ?? null,
    detect_method: player && apiUrl ? "player_api" : url ? "video_src" : "video_dom",
    confidence: explicit ? "high" : type === "unknown" ? "low" : "medium",
    is_playing: !video.paused && !video.ended && video.readyState >= 3,
    is_primary: null,
    ...(video.videoWidth > 0 ? { width: video.videoWidth } : {}),
    ...(video.videoHeight > 0 ? { height: video.videoHeight } : {}),
  }
}

function resourceCandidates(windows: Set<Window>, routeStart: number, items: MediaItem[]): MediaItem[] {
  const known = new Set(items.map(item => item.play_url))
  const candidates: MediaItem[] = []
  for (const w of windows) {
    const performance = w.performance
    const entries = performance?.getEntriesByType("resource").slice(-200) ?? []
    for (let i = entries.length - 1; i >= 0 && candidates.length < 5; i--) {
      const entry = entries[i]
      if (performance.timeOrigin + entry.startTime < routeStart) continue
      if (!/\.(m3u8|mpd|mp4|flv)(?:[?#]|$)/i.test(entry.name)) continue
      const url = mediaUrl(entry.name)
      const protocol = protocolOf(url)
      if (!url || protocol === "unknown" || known.has(url.href)) continue
      known.add(url.href)
      candidates.push({
        media_type: "unknown", protocol, player: "unknown", play_url: url.href,
        detect_method: "performance", confidence: "low", is_playing: null, is_primary: null,
      })
    }
  }
  return candidates
}

// A single .ts request can be an HLS segment. Only consider repeated range
// loads of one file on a page with a dedicated JSMpeg canvas.
function staticTransportSource(view: Window, routeStart: number): URL | null {
  const performance = view.performance
  const entries = performance?.getEntriesByType("resource").slice(-200) ?? []
  let source: URL | null = null
  let count = 0
  for (const entry of entries) {
    if (performance.timeOrigin + entry.startTime < routeStart) continue
    if (/\.m3u8(?:[?#]|$)/i.test(entry.name)) return null
    if (!/\.ts(?:[?#]|$)/i.test(entry.name)) continue
    const url = mediaUrl(entry.name)
    if (!url || (source && source.href !== url.href)) return null
    source = url
    count++
  }
  return count >= 2 ? source : null
}

type JSMpegWatcher = ReturnType<typeof watchJSMpeg>

function readCanvases(root: Document | ShadowRoot, view: Window, routeStart: number, watcher: JSMpegWatcher): MediaItem[] {
  const items: MediaItem[] = []
  const sourceFor = watcher.scan(view)
  const canvases = root.querySelectorAll("canvas")
  for (const canvas of Array.from(canvases)) {
    try {
      const source = sourceFor(canvas)
      if (source === null) continue
      const player = source?.player
      if (player?.destroyed || player?.playerFailed) continue
      if (!source && !canvas.matches("canvas#jsmpegCanvas, #jsmpegCanvas canvas")) continue
      let url: URL | null = null
      if (source && typeof source.url === "string") url = mediaUrl(source.url, canvas.baseURI)
      else if (!source && canvases.length === 1) url = staticTransportSource(view, routeStart)
      const type = source?.type ?? "unknown"
      items.push({
        player: "jsmpeg", media_type: type, protocol: protocolOf(url), play_url: url?.href ?? null,
        detect_method: source ? "player_api" : url ? "performance" : "video_dom",
        confidence: type === "unknown" ? "low" : "high",
        is_playing: typeof player?.paused === "boolean"
          ? !player.paused && (player.readyState === undefined || player.readyState >= 3) : null,
        is_primary: null,
      })
    } catch { /* The decoder may be shutting down during the scan. */ }
  }
  return items
}

export function createMediaProbe(w: Window, routeStart: number, jsmpeg: JSMpegWatcher, appid: string): () => MediaSnapshot[] {
  const history = new WeakMap<HTMLVideoElement, PlaybackWindow>()
  const page = new URL(w.location.href)
  const hasLessonAdapter = appid === "qdd-bwfgv27j"
    && page.hostname === "lsstudy.qdd.citv.cn" && page.pathname === "/live/live-room"
  return () => {
    const windows = new Set<Window>([w])
    const players = new Map<Window, Map<HTMLVideoElement, PlayerSource>>()
    const items: MediaItem[] = []
    for (const root of accessibleRoots(w.document)) {
      const owner = root.ownerDocument ?? root as Document
      const view = owner.defaultView ?? w
      windows.add(view)
      if (!players.has(view)) players.set(view, playerSources(view))
      items.push(...readCanvases(root, view, routeStart, jsmpeg))
      for (const video of Array.from(root.querySelectorAll("video"))) {
        const item = readVideo(video, players.get(view)?.get(video), history)
        if (hasLessonAdapter && view === w && item.play_url) {
          Object.assign(item, readLessonSchedule(video, item.play_url))
        }
        items.push(item)
      }
    }
    const videoCount = items.length
    if (videoCount === 1) items[0].is_primary = true
    if (!videoCount || items.some(item => item.protocol === "unknown" && !(item.player === "jsmpeg" && item.play_url))) {
      items.push(...resourceCandidates(windows, routeStart, items))
    }
    if (!items.length) return [{ has_video: false, has_live: false, is_meaningful: false, media_list: [] }]
    return items.map((item, index) => ({
      has_video: index < videoCount,
      has_live: item.media_type === "live",
      is_meaningful: index < videoCount,
      media_list: [item],
    }))
  }
}

export function mediaFingerprint(snapshot: MediaSnapshot): string {
  const [item] = snapshot.media_list
  if (!item) return "[]"
  return JSON.stringify([
    snapshot.has_video, item.media_type, item.protocol, item.player, item.play_url, item.detect_method,
    item.is_primary, item.live_title, item.start_time, item.end_time, item.live_status,
  ])
}
