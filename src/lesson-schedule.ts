export interface LessonSchedule {
  live_title?: string
  start_time?: string
  end_time?: string
  live_status?: "pending" | "live" | "ended"
}

interface LessonInfo {
  id?: unknown
  name?: unknown
  startTime?: unknown
  endTime?: unknown
  lessonStatus?: unknown
}

interface PlayerProps {
  lessonInfo?: LessonInfo
  livePlayUrl?: string
  currentConfig?: { livePlayUrl?: string }
}

interface PlayerFiber {
  return?: PlayerFiber
  memoizedProps?: PlayerProps
  stateNode?: { props?: PlayerProps }
}

const encoder = new TextEncoder()
const rfc3339 = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

function scheduleTime(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 253402300799999) {
    return new Date(value).toISOString()
  }
  if (typeof value !== "string" || !rfc3339.test(value) || !Number.isFinite(Date.parse(value))) return
  const day = value.slice(0, 10)
  if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day) return value
}

function fractionalNanoseconds(value: string): number {
  return Number(/\.(\d+)/.exec(value)?.[1].padEnd(9, "0") ?? 0)
}

function lessonSchedule(lesson: LessonInfo): LessonSchedule {
  const schedule: LessonSchedule = {}
  const { name } = lesson
  if (typeof name === "string" && name.trim() && !name.includes("\0") && encoder.encode(name).length <= 512) {
    schedule.live_title = name
  }
  const start = scheduleTime(lesson.startTime)
  const end = scheduleTime(lesson.endTime)
  const order = start && end
    ? Date.parse(start) - Date.parse(end) || fractionalNanoseconds(start) - fractionalNanoseconds(end)
    : 0
  if (order <= 0) {
    if (start) schedule.start_time = start
    if (end) schedule.end_time = end
  }
  switch (lesson.lessonStatus) {
    case 1:
    case "1":
      schedule.live_status = "pending"
      break
    case 2:
    case "2":
      schedule.live_status = "live"
      break
    case 3:
    case "3":
      schedule.live_status = "ended"
      break
  }
  return schedule
}

export function readLessonSchedule(video: HTMLVideoElement, playUrl: string): LessonSchedule | undefined {
  try {
    // TCPlayer may wrap the original React-rendered video in a player element.
    let element = video.closest("#player-container")
    for (let depth = 0; element && depth < 6; depth++, element = element.parentElement) {
      const key = Object.getOwnPropertyNames(element).find(name =>
        name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"))
      if (!key) continue
      let fiber: PlayerFiber | undefined = Object.getOwnPropertyDescriptor(element, key)?.value
      for (let parent = 0; fiber && parent < 20; parent++, fiber = fiber.return) {
        const props = fiber.stateNode?.props ?? fiber.memoizedProps
        const lesson = props?.lessonInfo
        const source = props?.livePlayUrl || props?.currentConfig?.livePlayUrl
        if (!lesson || !source) continue
        const { id } = lesson
        const validID = typeof id === "string" ? !!id.trim() : typeof id === "number" && Number.isSafeInteger(id) && id > 0
        if (validID && new URL(source, video.baseURI).href === playUrl) return lessonSchedule(lesson)
      }
    }
  } catch { /* The page may change its player implementation. */ }
}
