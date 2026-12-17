import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_MAX_AUDIO_BYTES = 20 * 1024 * 1024
export const DEFAULT_MAX_VIDEO_BYTES = 40 * 1024 * 1024

const MEDIA = new Map([
  ['.mp3', { kind: 'audio', format: 'mp3', mime: 'audio/mpeg' }],
  ['.wav', { kind: 'audio', format: 'wav', mime: 'audio/wav' }],
  ['.m4a', { kind: 'audio', format: 'm4a', mime: 'audio/mp4' }],
  ['.aac', { kind: 'audio', format: 'aac', mime: 'audio/aac' }],
  ['.mp4', { kind: 'video', format: 'mp4', mime: 'video/mp4' }],
  ['.mov', { kind: 'video', format: 'mov', mime: 'video/mov' }],
  ['.avi', { kind: 'video', format: 'avi', mime: 'video/avi' }],
])

const FILE_HANDLE = /\[File "((?:\\.|[^"\\])*)" \((\d+) bytes, sha256:([0-9a-f]{8})\): verbatim read-only copy saved at "((?:\\.|[^"\\])*)"\. Read that path[^\]]*\]/
const NATIVE_MODEL = /^(?:(?:coze|seed)-2-2-turbo(?:-261215)?|qwen3\.5-omni-plus|qwen3\.8-omni-flash)$/i
const QWEN_OMNI_MODEL = /^qwen3\.(?:5-omni-plus|8-omni-flash)$/i
const TARGET_HOSTS = new Set(['tokensatu.cn'])
const NATIVE_GUIDANCE_MARKER = '[dsh-tuotu-native-media:native-input]'
const NATIVE_GUIDANCE = [
  NATIVE_GUIDANCE_MARKER,
  'This request includes audio or video that the harness already loaded and attached as native model input.',
  'You directly perceive that content; it is first-class perception, not merely a file path and not a transcript supplied by the harness.',
  'Answer from your native perception. Do not claim that you cannot hear or see audio or video.',
  'Do not run ffmpeg, ffprobe, whisper, ASR, OCR, read, glob, or other file tools just to hear, see, transcribe, or confirm the attached media, and do not describe your own direct perception as a transcript.',
  'Use conversion or file tools only when the user specifically asks for an operation beyond understanding, such as exact timestamps, a verbatim transcript, translation, clipping, or editing.',
  'For this request, this native media notice takes precedence over the generic @file instruction to read referenced files.',
].join(' ')
const MEDIA_EXTENSIONS = [...MEDIA.keys()].map(extension => extension.slice(1)).join('|')
const QUOTED_MEDIA = new RegExp(`(?:@"|["'\`])([^\\r\\n"'\`]+?\\.(?:${MEDIA_EXTENSIONS}))(?:"|['\`])`, 'gi')
const LINKED_MEDIA = new RegExp(`\\]\\(([^)\\r\\n]+?\\.(?:${MEDIA_EXTENSIONS}))\\)`, 'gi')
const ABSOLUTE_MEDIA = new RegExp(`(?<![\\w:./-])(?:(?:~|\\.\\.?)?\\/[^\\s"'\`<>，。；：、！？]+?)\\.(?:${MEDIA_EXTENSIONS})(?![\\w])`, 'gi')

function unquote(value) {
  return JSON.parse(`"${value}"`)
}

export function isNativeMediaModel(model) {
  return typeof model === 'string' && NATIVE_MODEL.test(model)
}

export function isTargetChatUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:'
      && TARGET_HOSTS.has(parsed.hostname.toLowerCase())
      && /\/chat\/completions\/?$/.test(parsed.pathname)
  } catch {
    return false
  }
}

export function mediaKindForPath(filePath) {
  return MEDIA.get(extname(filePath).toLowerCase())
}

/** Resolve an explicit user path, file URL, or `~/` reference without reading it. */
export function resolveUserMediaPath(candidate, cwd = process.cwd()) {
  let value = candidate.trim()
  if (value.startsWith('@')) value = value.slice(1).trim()
  if (value.startsWith('~')) value = resolve(homedir(), value.slice(1))
  else if (value.startsWith('file://')) return resolve(fileURLToPath(value))
  else value = resolve(cwd, value)
  return value
}

function tidyPathCandidate(value) {
  let clean = value.trim().replace(/^[([{<"'`]+/u, '').replace(/^@+/, '')
  clean = clean.replace(/[)\]}>;:,!?，。；：、！？…"'`]+$/u, '')
  while (clean.endsWith('.')) clean = clean.slice(0, -1)
  return clean
}

/**
 * Find supported audio/video paths in ordinary user prose, including DSH's
 * `@path`, `@"path with spaces"`, quoted paths, file URLs, and Markdown links.
 * Candidates are still existence-checked by the reader before any byte is sent.
 */
export function extractMediaPathCandidates(text) {
  const found = []
  const seen = new Set()
  const masked = text.split('')
  const add = (value, index) => {
    const candidate = tidyPathCandidate(value)
    if (!mediaKindForPath(candidate) || seen.has(candidate)) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) && !/^file:\/\//i.test(candidate)) return
    seen.add(candidate)
    found.push({ candidate, index })
  }

  for (const pattern of [QUOTED_MEDIA, LINKED_MEDIA]) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(text)) !== null) {
      add(match[1], match.index)
      for (let index = match.index; index < pattern.lastIndex; index++) masked[index] = ' '
    }
  }

  // Absolute paths inside a quoted sentence or Markdown link are real path
  // tokens even though the entire quoted/match span is not itself a filename.
  ABSOLUTE_MEDIA.lastIndex = 0
  let absolute
  while ((absolute = ABSOLUTE_MEDIA.exec(text)) !== null) add(absolute[0], absolute.index)

  // Whitespace-delimited paths and bare filenames. Quoted paths with spaces
  // were already captured above and removed from this pass, so a word inside
  // a quoted filename cannot become a second accidental attachment.
  const rest = masked.join('')
  const tokenPattern = /[^\s\u3000，。；：、！？!?]+/gu
  let token
  while ((token = tokenPattern.exec(rest)) !== null) add(token[0], token.index)
  return found.sort((left, right) => left.index - right.index).map(entry => entry.candidate)
}

function inside(root, candidate) {
  const relation = relative(root, candidate)
  return relation === '' || (!relation.startsWith(`..${sep}`) && relation !== '..' && !relation.isAbsolute?.())
}

/**
 * Read a media file the user explicitly referenced by local path. Relative
 * paths are resolved against the Session working directory.
 */
export function createLocalMediaReader(options = {}) {
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
  const maxVideoBytes = options.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES
  return async function readLocalMedia(candidate, cwd) {
    const resolved = resolveUserMediaPath(candidate, cwd)
    const realPath = await realpath(resolved)
    const media = mediaKindForPath(realPath)
    if (media === undefined) throw new Error('referenced file is not a supported audio or video')
    const info = await stat(realPath)
    const maxBytes = media.kind === 'audio' ? maxAudioBytes : maxVideoBytes
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
      throw new Error('referenced media is empty, not a file, or exceeds the native inline limit')
    }
    return { data: await readFile(realPath), path: realPath, media }
  }
}

/** Create a reader that only accepts intact objects in DSH's content-addressed store. */
export function createVerifiedMediaReader(attachmentRoot, options = {}) {
  const root = resolve(attachmentRoot)
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
  const maxVideoBytes = options.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES
  let realRoot

  return async function readVerifiedMedia({ path, bytes, digest, media }) {
    realRoot ??= await realpath(root)
    const realPath = await realpath(path)
    if (!inside(realRoot, realPath) || !inside(resolve(realRoot, 'files'), realPath)) {
      throw new Error('attachment path is outside the file object store')
    }
    const info = await stat(realPath)
    const maxBytes = media.kind === 'audio' ? maxAudioBytes : maxVideoBytes
    if (!info.isFile() || info.size > maxBytes || Number(bytes) > maxBytes) {
      throw new Error('attachment exceeds the native inline media limit')
    }
    const data = await readFile(realPath)
    const hash = createHash('sha256').update(data).digest('hex')
    if (data.length !== Number(bytes) || !hash.startsWith(digest)) {
      throw new Error('attachment failed byte-count or SHA-256 verification')
    }
    return data
  }
}

function encodeMedia(media, data) {
  const encoded = data.toString('base64')
  return { encoded, uri: `data:${media.mime};base64,${encoded}` }
}

function addNativeGuidance(messages) {
  const first = messages[0]
  if (first?.role !== 'system' && first?.role !== 'developer') return
  if (typeof first.content === 'string') {
    if (!first.content.includes(NATIVE_GUIDANCE_MARKER)) {
      first.content = first.content.length > 0 ? `${first.content}\n\n${NATIVE_GUIDANCE}` : NATIVE_GUIDANCE
    }
    return
  }
  if (!Array.isArray(first.content)) first.content = []
  if (first.content.some(part => part?.type === 'text' && part.text?.includes(NATIVE_GUIDANCE_MARKER))) return
  first.content.push({ type: 'text', text: NATIVE_GUIDANCE })
}

function nativeNote(media, name) {
  return `[Native ${media.kind} ${JSON.stringify(name)} is attached directly below as native model input. You perceive it directly; use that perception without transcription, frame extraction, or file tools merely to understand it.]`
}

/**
 * Replace recognized path-handle paragraphs in one parsed Chat Completions body.
 * The body is mutated only when at least one verified media part is inserted.
 */
export async function transformChatBody(body, readMedia, options = {}) {
  let changed = false
  let mediaCount = 0
  if (!Array.isArray(body?.messages)) return { changed, mediaCount }
  const seenPaths = new Set()

  for (const message of body.messages) {
    // Audio/video inputs are only portable in user turns across the supported
    // Tuotu routes; leave system/assistant/tool content untouched.
    if (message?.role !== 'user') continue
    if (!Array.isArray(message.content)) continue
    const nextContent = []
    let messageChanged = false

    for (const part of message.content) {
      if (part?.type !== 'text' || typeof part.text !== 'string') {
        nextContent.push(part)
        continue
      }

      const additions = []
      const localNotes = []
      const addNative = (media, data) => {
        const { encoded, uri } = encodeMedia(media, data)
        if (media.kind === 'audio') {
          // Tuotu's Ark routes take raw base64, while its Qwen-Omni routes
          // require a data URI in the same input_audio.data field.
          additions.push({
            type: 'input_audio',
            input_audio: { data: QWEN_OMNI_MODEL.test(body.model) ? uri : encoded, format: media.format },
          })
        } else {
          additions.push({ type: 'video_url', video_url: { url: uri } })
        }
      }

      const pattern = new RegExp(FILE_HANDLE.source, 'g')
      let match
      let cursor = 0
      let nextText = ''
      let replacedHandle = false
      while ((match = pattern.exec(part.text)) !== null) {
        const name = unquote(match[1])
        const bytes = Number(match[2])
        const digest = match[3]
        const path = unquote(match[4])
        const media = mediaKindForPath(path)
        if (media === undefined) continue

        let data
        try {
          data = await readMedia({ path, bytes, digest, media, name })
        } catch {
          // Unsupported, oversized, missing, or untrusted objects retain the
          // original deterministic path-handle behavior.
          continue
        }

        nextText += part.text.slice(cursor, match.index)
        nextText += nativeNote(media, name)
        cursor = pattern.lastIndex
        replacedHandle = true
        seenPaths.add(resolve(path))
        addNative(media, data)
      }

      // DSH's @file references are ordinary prompt text. Treat a readable
      // media path in a user turn as implicit intent to understand that media.
      if (typeof options.readLocalMedia === 'function') {
        const cwd = typeof options.cwd === 'function' ? options.cwd() : options.cwd
        for (const candidate of extractMediaPathCandidates(part.text)) {
          let resolved
          try {
            resolved = resolveUserMediaPath(candidate, cwd)
          } catch {
            continue
          }
          if (seenPaths.has(resolved)) continue
          let local
          try {
            local = await options.readLocalMedia(candidate, cwd)
          } catch {
            continue
          }
          if (seenPaths.has(local.path)) continue
          seenPaths.add(resolved)
          seenPaths.add(local.path)
          addNative(local.media, local.data)
          localNotes.push(nativeNote(local.media, basename(local.path)))
        }
      }

      if (additions.length === 0) {
        nextContent.push(part)
        continue
      }
      if (replacedHandle) {
        nextText += part.text.slice(cursor)
        nextContent.push({ ...part, text: nextText })
      } else {
        // Keep explicit user path text intact; append the native media beside it.
        nextContent.push(part)
      }
      if (localNotes.length > 0) {
        nextContent.push({ type: 'text', text: localNotes.join('\n') })
      }
      nextContent.push(...additions)
      changed = true
      messageChanged = true
      mediaCount += additions.length
    }

    if (messageChanged) {
      // Assigning per message is safe because JSON.parse produced this body.
      message.content = nextContent
    }
  }

  if (changed) addNativeGuidance(body.messages)
  return { changed, mediaCount }
}

async function requestText(input, init) {
  if (typeof init?.body === 'string') return init.body
  if (init?.body instanceof Uint8Array) return Buffer.from(init.body).toString('utf8')
  if (init?.body === undefined && input instanceof Request) return input.clone().text()
  return undefined
}

/** Build the narrow fetch wrapper used by the Host plugin and tests. */
export function createNativeMediaFetch(baseFetch, readMedia, options = {}) {
  const logger = options.logger
  return async function nativeMediaFetch(input, init) {
    const url = input instanceof Request ? input.url : String(input)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const modelHint = typeof init?.body === 'string' ? init.body : ''
    if (method !== 'POST' || !isTargetChatUrl(url)) return baseFetch(input, init)
    const purpose = typeof options.resolvePurpose === 'function' ? options.resolvePurpose() : options.purpose
    // Session titles, compaction summaries and other auxiliary calls are not
    // conversation turns. Never upload their path-looking prompt text as media.
    if (purpose !== undefined) return baseFetch(input, init)
    if (modelHint && !NATIVE_MODEL.test(modelHint.match(/"model"\s*:\s*"([^"]+)"/)?.[1] ?? '')) {
      return baseFetch(input, init)
    }

    const text = await requestText(input, init)
    if (text === undefined) return baseFetch(input, init)

    let body
    try {
      body = JSON.parse(text)
    } catch {
      return baseFetch(input, init)
    }
    if (!isNativeMediaModel(body?.model)) return baseFetch(input, init)

    let result
    try {
      const cwd = typeof options.resolveCwd === 'function' ? options.resolveCwd() : options.cwd
      result = await transformChatBody(body, readMedia, {
        cwd,
        readLocalMedia: options.readLocalMedia,
      })
    } catch (error) {
      logger?.warn?.('native-media: request conversion failed; forwarding unchanged', error)
      return baseFetch(input, init)
    }
    if (!result.changed) return baseFetch(input, init)

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.delete('content-length')
    const nextBody = JSON.stringify(body)
    logger?.info?.(`native-media: sent ${result.mediaCount} attachment(s) natively for ${body.model}`)

    if (input instanceof Request) {
      const nextRequest = new Request(input, {
        ...init,
        body: nextBody,
        headers,
      })
      return baseFetch(nextRequest)
    }
    return baseFetch(input, { ...init, body: nextBody, headers })
  }
}
