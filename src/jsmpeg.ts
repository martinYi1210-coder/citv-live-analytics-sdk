interface Player {
  paused?: boolean
  destroyed?: boolean
  playerFailed?: boolean
  readyState?: number
  destroy?(): void
}

interface Decoder extends Player {
  canvas: HTMLCanvasElement
  url: string
}

interface LivePage {
  liveStatus?: number | string
  isReplay?: boolean
  isWarmUp?: boolean
  $refs?: { livePlayer?: { jsmpegDecoder?: Decoder, useJSMpeg?: boolean } }
}

interface Source {
  url: string
  player: Player
  type: "live" | "vod" | "unknown"
}

type Library = { Player: new (url: string, options: { canvas?: HTMLCanvasElement }) => Player }

function currentDecoder(w: Window): (Source & { canvas: HTMLCanvasElement }) | undefined {
  try {
    const getPages = Object.getOwnPropertyDescriptor(w, "getCurrentPages")?.value
    if (typeof getPages !== "function") return
    const pages = getPages.call(w)
    const page = pages[pages.length - 1]
    const vm: LivePage = page?.$vm ?? page
    const component = vm?.$refs?.livePlayer
    const decoder = component?.jsmpegDecoder
    if (!decoder?.canvas || component?.useJSMpeg === false) return
    // Replay also sets liveStatus to 1. Require both flags before declaring live.
    let type: Source["type"] = "unknown"
    if (vm.isReplay === true || vm.isWarmUp === true) type = "vod"
    else if (vm.isReplay === false && vm.isWarmUp === false && Number(vm.liveStatus) === 1) type = "live"
    return { canvas: decoder.canvas, url: decoder.url, player: decoder, type }
  } catch { return }
}

export function watchJSMpeg(w: Window) {
  const sources = new WeakMap<HTMLCanvasElement, Source | null>()
  let restore: (() => void) | undefined
  let installed: Library["Player"] | undefined
  let active = true

  function install() {
    try {
      const library: Library | undefined = Object.getOwnPropertyDescriptor(w, "JSMpeg")?.value
      const original = library?.Player
      if (!library || typeof original !== "function" || original === installed) return
      restore?.()
      const wrapped = new Proxy(original, {
        construct(target, args, newTarget) {
          const player = Reflect.construct(target, args, newTarget)
          try {
            const [url, options] = args
            const canvas = options?.canvas
            if (active && canvas?.localName === "canvas" && typeof url === "string") {
              sources.set(canvas, { url, player, type: "unknown" })
              const destroy = player.destroy
              if (typeof destroy === "function") {
                player.destroy = function (this: Player, ...params: unknown[]) {
                  const result = Reflect.apply(destroy, this, params)
                  if (sources.get(canvas)?.player === this) sources.set(canvas, null)
                  return result
                }
              }
            }
          } catch { /* Tracking must never prevent playback. */ }
          return player
        },
      })
      library.Player = wrapped
      installed = wrapped
      restore = () => {
        if (library.Player === wrapped) library.Player = original
      }
    } catch { /* Read-only libraries can still expose a uni-app decoder. */ }
  }

  // Capture script load before the application's onload creates its first player.
  const onLoad = (event: Event) => {
    if ((event.target as Element | null)?.localName === "script") install()
  }
  w.document.addEventListener("load", onLoad, true)
  install()
  return {
    scan(view: Window) {
      if (view === w) install()
      const decoder = currentDecoder(view)
      return (canvas: HTMLCanvasElement) => {
        if (decoder?.canvas === canvas) return decoder
        // A destroyed player can leave its marked canvas and old resource entries behind.
        return sources.get(canvas)
      }
    },
    destroy() {
      active = false
      w.document.removeEventListener("load", onLoad, true)
      try { restore?.() } catch { /* The page may have frozen the library. */ }
    },
  }
}
