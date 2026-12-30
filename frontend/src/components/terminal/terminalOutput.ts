const MAX_FRAME_WRITE_BYTES = 256 * 1024 // 单 rAF 帧写入上限 256 KiB
const MICRO_DIRECT_WRITE_MAX_BYTES = 256 // 单键输入/短控制包在非大流窗口 0ms 零等帧直写
const FAST_DIRECT_WRITE_MAX_BYTES = 4096 // 低频直写最大小包 4 KiB
const FAST_DIRECT_WRITE_IDLE_MS = 8 // 小包空闲直写间隔阈值 8ms
const BURST_WINDOW_MS = 32 // 大流量突发合批窗口，结束后恢复单键零等帧直写
const BACKGROUND_THROTTLE_MS = 250 // 不可见标签低频合批消费间隔
const BACKGROUND_MAX_BUFFER_BYTES = 128 * 1024 // 不可见标签积压上限 128 KiB

interface TerminalOutputOptions {
  isVisible: () => boolean
  write: (payload: Uint8Array, isBackground: boolean) => void
  writeExit: (reason: string) => void
}

export function createTerminalOutput({ isVisible, write, writeExit }: TerminalOutputOptions) {
  let closed = false
  let writeRafId = 0
  let backgroundTimer: ReturnType<typeof setTimeout> | null = null
  let writeQueue: Uint8Array[] = []
  let queueHead = 0
  let queuedBytes = 0
  let lastWriteAt = 0
  let burstUntil = 0
  let pendingExit: string | undefined

  const scheduleBackgroundFlush = () => {
    if (closed || backgroundTimer || queueHead >= writeQueue.length) return
    backgroundTimer = setTimeout(() => {
      backgroundTimer = null
      if (!closed) flushWriteQueue(!isVisible())
    }, BACKGROUND_THROTTLE_MS)
  }

  const flushWriteQueue = (isBackground: boolean) => {
    if (!isBackground) writeRafId = 0
    if (closed || queueHead >= writeQueue.length) return

    let payload: Uint8Array
    const remainingCount = writeQueue.length - queueHead

    if (queuedBytes <= MAX_FRAME_WRITE_BYTES) {
      if (remainingCount === 1) {
        payload = writeQueue[queueHead]
      } else {
        payload = new Uint8Array(queuedBytes)
        let offset = 0
        for (let i = queueHead; i < writeQueue.length; i += 1) {
          payload.set(writeQueue[i], offset)
          offset += writeQueue[i].byteLength
        }
      }
      writeQueue.length = 0
      queueHead = 0
      queuedBytes = 0
    } else {
      payload = new Uint8Array(MAX_FRAME_WRITE_BYTES)
      let offset = 0
      let remaining = MAX_FRAME_WRITE_BYTES
      while (remaining > 0 && queueHead < writeQueue.length) {
        const head = writeQueue[queueHead]
        if (head.byteLength <= remaining) {
          payload.set(head, offset)
          offset += head.byteLength
          remaining -= head.byteLength
          queueHead += 1
        } else {
          payload.set(head.subarray(0, remaining), offset)
          writeQueue[queueHead] = head.subarray(remaining)
          offset += remaining
          remaining = 0
        }
      }
      queuedBytes -= MAX_FRAME_WRITE_BYTES

      if (queueHead >= writeQueue.length) {
        writeQueue.length = 0
        queueHead = 0
      } else if (queueHead >= 64 && queueHead * 2 >= writeQueue.length) {
        writeQueue = writeQueue.slice(queueHead)
        queueHead = 0
      }

      if (queueHead < writeQueue.length) {
        if (isVisible()) {
          writeRafId = requestAnimationFrame(() => flushWriteQueue(false))
        } else {
          scheduleBackgroundFlush()
        }
      }
    }

    lastWriteAt = performance.now()
    write(payload, isBackground)
    if (queuedBytes === 0 && pendingExit !== undefined) {
      writeExit(pendingExit)
      pendingExit = undefined
    }
  }

  const flushVisible = () => {
    if (closed) return
    if (backgroundTimer) {
      clearTimeout(backgroundTimer)
      backgroundTimer = null
    }
    burstUntil = 0
    if (queueHead < writeQueue.length && !writeRafId) {
      flushWriteQueue(false)
    }
  }

  const enqueue = (slice: Uint8Array) => {
    if (closed) return
    if (!isVisible()) {
      writeQueue.push(slice)
      queuedBytes += slice.byteLength
      if (queuedBytes >= BACKGROUND_MAX_BUFFER_BYTES) {
        if (backgroundTimer) {
          clearTimeout(backgroundTimer)
          backgroundTimer = null
        }
        flushWriteQueue(true)
      } else {
        scheduleBackgroundFlush()
      }
      return
    }

    const now = performance.now()
    const queueIdle = queueHead >= writeQueue.length && !writeRafId
    const canDirectWrite =
      queueIdle &&
      now >= burstUntil &&
      (slice.byteLength <= MICRO_DIRECT_WRITE_MAX_BYTES ||
        (slice.byteLength <= FAST_DIRECT_WRITE_MAX_BYTES &&
          now - lastWriteAt > FAST_DIRECT_WRITE_IDLE_MS))

    if (canDirectWrite) {
      lastWriteAt = now
      return write(slice, false)
    }

    if (slice.byteLength > FAST_DIRECT_WRITE_MAX_BYTES || !queueIdle) {
      burstUntil = now + BURST_WINDOW_MS
    }
    writeQueue.push(slice)
    queuedBytes += slice.byteLength
    if (!writeRafId) writeRafId = requestAnimationFrame(() => flushWriteQueue(false))
  }

  return {
    enqueue,
    flushVisible,
    get queuedBytes() {
      return queuedBytes
    },
    finish(reason: string) {
      // 退出提示是本地文本，排在末帧之后，不计入远端流量确认。
      if (queuedBytes === 0) writeExit(reason)
      else pendingExit = reason
    },
    dispose() {
      closed = true
      if (writeRafId) cancelAnimationFrame(writeRafId)
      if (backgroundTimer) clearTimeout(backgroundTimer)
      writeQueue.length = 0
      queueHead = 0
      queuedBytes = 0
      pendingExit = undefined
    }
  }
}
