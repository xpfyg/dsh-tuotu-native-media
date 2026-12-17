import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  createNativeMediaFetch,
  createLocalMediaReader,
  createVerifiedMediaReader,
  extractMediaPathCandidates,
  isNativeMediaModel,
  isTargetChatUrl,
  transformChatBody,
} from '../media.js'

const audio = Buffer.from('ID3-native-audio-test')
const video = Buffer.from('ftypisom-native-video-test')
const digest = data => createHash('sha256').update(data).digest('hex')

function handle({ name = 'sample.mp3', bytes = audio.length, sha = digest(audio).slice(0, 8), path } = {}) {
  return `[File ${JSON.stringify(name)} (${bytes} bytes, sha256:${sha}): verbatim read-only copy saved at ${JSON.stringify(path)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it.]`
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'native-media-test-'))
  const root = join(home, 'attachments', 'v1')
  const audioPath = join(root, 'files', 'ab', digest(audio), 'sample.mp3')
  const videoPath = join(root, 'files', 'cd', digest(video), 'sample.mp4')
  await mkdir(dirname(audioPath), { recursive: true })
  await mkdir(dirname(videoPath), { recursive: true })
  await writeFile(audioPath, audio)
  await writeFile(videoPath, video)
  const readMedia = createVerifiedMediaReader(root)
  return { root, audioPath, videoPath, readMedia }
}

test('model and endpoint allowlists are narrow', () => {
  assert.equal(isNativeMediaModel('coze-2-2-turbo'), true)
  assert.equal(isNativeMediaModel('coze-2-2-turbo-261215'), true)
  assert.equal(isNativeMediaModel('seed-2-2-turbo-261215'), true)
  assert.equal(isNativeMediaModel('qwen3.5-omni-plus'), true)
  assert.equal(isNativeMediaModel('qwen3.8-omni-flash'), true)
  assert.equal(isNativeMediaModel('coze-2-2-turbovisor'), false)
  assert.equal(isNativeMediaModel('qwen3.8-omni-flash-realtime'), false)
  assert.equal(isNativeMediaModel('doubao-seed-2-2-turbo-261215'), false)
  assert.equal(isNativeMediaModel('gpt-4o'), false)
  assert.equal(isTargetChatUrl('https://tokensatu.cn/v1/chat/completions'), true)
  assert.equal(isTargetChatUrl('https://ark.cn-beijing.volces.com/api/v3/chat/completions'), false)
  assert.equal(isTargetChatUrl('https://example.com/v1/chat/completions'), false)
  assert.equal(isTargetChatUrl('http://tokensatu.cn/v1/chat/completions'), false)
})

test('audio and video handles become native content parts', async t => {
  const { audioPath, videoPath, readMedia } = await fixture(t)
  const body = {
    model: 'coze-2-2-turbo',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: `${handle({ path: audioPath })}\n${handle({ name: 'clip.mp4', bytes: video.length, sha: digest(video).slice(0, 8), path: videoPath })}\nWhat happens?` },
      ],
    }],
  }
  const result = await transformChatBody(body, readMedia)
  assert.deepEqual(result, { changed: true, mediaCount: 2 })
  const parts = body.messages[0].content
  assert.equal(parts.length, 3)
  assert.match(parts[0].text, /Native audio "sample.mp3" is attached directly/)
  assert.match(parts[0].text, /Native video "clip.mp4" is attached directly/)
  assert.match(parts[0].text, /What happens\?/)
  assert.doesNotMatch(parts[0].text, /verbatim read-only copy/)
  assert.doesNotMatch(parts[0].text, /\[File "/)
  assert.deepEqual(parts[1], { type: 'input_audio', input_audio: { data: audio.toString('base64'), format: 'mp3' } })
  assert.equal(parts[2].type, 'video_url')
  assert.equal(parts[2].video_url.url, `data:video/mp4;base64,${video.toString('base64')}`)
})

test('Qwen Omni audio uses the required data URI while Ark audio uses raw base64', async t => {
  const { audioPath, readMedia } = await fixture(t)
  const makeBody = model => ({
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: handle({ path: audioPath }) }] }],
  })
  const ark = makeBody('seed-2-2-turbo-261215')
  const qwen = makeBody('qwen3.8-omni-flash')
  await transformChatBody(ark, readMedia)
  await transformChatBody(qwen, readMedia)
  const raw = audio.toString('base64')
  assert.equal(ark.messages[0].content[1].input_audio.data, raw)
  assert.equal(qwen.messages[0].content[1].input_audio.data, `data:audio/mpeg;base64,${raw}`)
  assert.equal(qwen.messages[0].content[1].input_audio.format, 'mp3')
})

test('ordinary files and invalid objects retain their original handles', async t => {
  const { root, audioPath, readMedia } = await fixture(t)
  const documentPath = join(root, 'files', 'ee', 'document', 'notes.pdf')
  const original = handle({ name: 'notes.pdf', bytes: 12, sha: '12345678', path: documentPath })
  const tampered = handle({ path: audioPath, bytes: audio.length + 1 })
  const body = { messages: [{ role: 'user', content: [{ type: 'text', text: `${original}\n${tampered}` }] }] }
  const result = await transformChatBody(body, readMedia)
  assert.deepEqual(result, { changed: false, mediaCount: 0 })
  assert.equal(body.messages[0].content[0].text, `${original}\n${tampered}`)
})

test('path mentions, @file references, quoted paths, links, and file URLs are recognized', () => {
  const text = [
    '先听 @/tmp/a.mp3，再听 @"/tmp/voice note.wav"，',
    '参考 [视频](/tmp/demo.mp4) 和 `file:///tmp/other.mov`。',
    '也可以直接看 /tmp/a.mp3。ht—— https://example.com/nope.mp3 不算。',
  ].join('\n')
  assert.deepEqual(extractMediaPathCandidates(text), [
    '/tmp/a.mp3',
    '/tmp/voice note.wav',
    '/tmp/demo.mp4',
    'file:///tmp/other.mov',
  ])
})

test('a plain user path is read directly without pre-uploading it', async t => {
  const home = await mkdtemp(join(tmpdir(), 'native-media-path-test-'))
  const work = join(home, 'work')
  await mkdir(work)
  await writeFile(join(work, 'voice note.mp3'), audio)
  await writeFile(join(work, 'clip.mp4'), video)
  const readLocalMedia = createLocalMediaReader()
  const body = {
    model: 'coze-2-2-turbo',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '听 @\"voice note.mp3\"，并看 ./clip.mp4，谢谢。' }] },
      { role: 'user', content: [{ type: 'text', text: '再听一次 /' + join(work, 'voice note.mp3') }] },
    ],
  }
  const result = await transformChatBody(body, async () => { throw new Error('no uploaded object') }, {
    readLocalMedia, cwd: work,
  })
  assert.deepEqual(result, { changed: true, mediaCount: 2 })
  const first = body.messages[0].content
  assert.equal(first.length, 4)
  assert.equal(first[0].text, '听 @\"voice note.mp3\"，并看 ./clip.mp4，谢谢。')
  assert.match(first[1].text, /Native audio "voice note.mp3" is attached directly/)
  assert.deepEqual(first[2].input_audio, { data: audio.toString('base64'), format: 'mp3' })
  assert.equal(first[3].video_url.url, `data:video/mp4;base64,${video.toString('base64')}`)
  // The same file mentioned again in a later user turn is not sent twice.
  assert.equal(body.messages[1].content.length, 1)
})

test('fetch wrapper converts plain local paths and uses the supplied Session cwd', async t => {
  const home = await mkdtemp(join(tmpdir(), 'native-media-fetch-path-test-'))
  await mkdir(join(home, 'clips'))
  await writeFile(join(home, 'clips', 'voice.wav'), audio)
  let received
  const nativeFetch = createNativeMediaFetch(async (url, init) => {
    received = { url, init }
    return new Response('ok')
  }, async () => { throw new Error('no uploaded object') }, {
    readLocalMedia: createLocalMediaReader(),
    resolveCwd: () => home,
  })
  const original = JSON.stringify({
    model: 'qwen3.8-omni-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我听下 @clips/voice.wav 的内容' }] }],
  })
  await nativeFetch('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST', body: original, headers: { 'content-type': 'application/json' },
  })
  const sent = JSON.parse(received.init.body)
  assert.equal(sent.messages[0].content.length, 3)
  assert.match(sent.messages[0].content[1].text, /Native audio "voice.wav"/)
  assert.match(sent.messages[0].content[2].input_audio.data, /^data:audio\/wav;base64,/)
})

test('auxiliary title or compaction calls do not upload path-looking prompt text', async t => {
  const home = await mkdtemp(join(tmpdir(), 'native-media-purposed-test-'))
  await writeFile(join(home, 'voice.mp3'), audio)
  let received
  const originalBody = JSON.stringify({
    model: 'coze-2-2-turbo',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Create a title from @voice.mp3' }] }],
  })
  const nativeFetch = createNativeMediaFetch(async (url, init) => {
    received = init.body
    return new Response('ok')
  }, async () => { throw new Error('not upload') }, {
    readLocalMedia: createLocalMediaReader(),
    resolveCwd: () => home,
    resolvePurpose: () => 'session-title',
  })
  await nativeFetch('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST', body: originalBody, headers: { 'content-type': 'application/json' },
  })
  assert.equal(received, originalBody)
})

test('successful native conversion tells the model to trust perception instead of tool detours', async t => {
  const home = await mkdtemp(join(tmpdir(), 'native-media-guidance-test-'))
  await writeFile(join(home, 'voice.mp3'), audio)
  const readLocalMedia = createLocalMediaReader()
  const ordinary = {
    model: 'coze-2-2-turbo',
    messages: [
      { role: 'system', content: 'Generic @file rule: use the read tool when file contents are needed.' },
      { role: 'user', content: [{ type: 'text', text: 'listen to @voice.mp3' }] },
    ],
  }
  const untouched = await transformChatBody(ordinary, async () => { throw new Error('not an upload') }, {
    readLocalMedia, cwd: home,
  })
  assert.equal(untouched.changed, true)
  const system = ordinary.messages[0].content
  assert.match(system, /dsh-tuotu-native-media:native-input/)
  assert.match(system, /Do not claim that you cannot hear or see audio or video/)
  assert.match(system, /Do not run ffmpeg, ffprobe, whisper, ASR, OCR, read, glob/)
  assert.match(system, /takes precedence over the generic @file instruction/)
  // The original generic instruction is preserved, not silently rewritten.
  assert.match(system, /Generic @file rule/)

  const noMedia = {
    model: 'coze-2-2-turbo',
    messages: [
      { role: 'system', content: 'Unchanged system prompt.' },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
  }
  const none = await transformChatBody(noMedia, async () => { throw new Error('not an upload') }, {
    readLocalMedia, cwd: home,
  })
  assert.equal(none.changed, false)
  assert.equal(noMedia.messages[0].content, 'Unchanged system prompt.')
})

test('a path outside the attachment store cannot be read', async t => {
  const { readMedia } = await fixture(t)
  const outside = join(tmpdir(), `outside-${process.pid}.mp3`)
  await writeFile(outside, audio)
  await assert.rejects(readMedia({
    path: outside, bytes: audio.length, digest: digest(audio).slice(0, 8), media: { kind: 'audio' },
  }), /outside/)
})

test('fetch wrapper changes the request body and preserves streaming response', async t => {
  const { audioPath, readMedia } = await fixture(t)
  let received
  const response = new Response('data: {"choices":[]}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  const baseFetch = async (url, init) => {
    received = { url, init }
    return response
  }
  const nativeFetch = createNativeMediaFetch(baseFetch, readMedia)
  const originalBody = JSON.stringify({
    model: 'coze-2-2-turbo-261215',
    stream: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: handle({ path: audioPath }) }] }],
  })
  const result = await nativeFetch('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST',
    body: originalBody,
    headers: { authorization: 'Bearer test', 'content-length': String(originalBody.length) },
  })
  assert.equal(result, response)
  assert.equal(received.init.headers.has('content-length'), false)
  assert.equal(received.init.headers.get('authorization'), 'Bearer test')
  const sent = JSON.parse(received.init.body)
  assert.equal(sent.stream, true)
  assert.equal(sent.messages[0].content[1].type, 'input_audio')
})

test('fetch wrapper converts an OpenAI SDK style Request input', async t => {
  const { audioPath, readMedia } = await fixture(t)
  let received
  const nativeFetch = createNativeMediaFetch(async request => {
    received = request
    return new Response('{"choices":[]}')
  }, readMedia)
  const body = JSON.stringify({
    model: 'qwen3.8-omni-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: handle({ path: audioPath }) }] }],
  })
  const request = new Request('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST',
    body,
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
  })
  await nativeFetch(request)
  assert.ok(received instanceof Request)
  const sent = await received.json()
  assert.equal(sent.messages[0].content[1].type, 'input_audio')
  assert.match(sent.messages[0].content[1].input_audio.data, /^data:audio\/mpeg;base64,/)
  assert.equal(received.headers.get('authorization'), 'Bearer test')
})

test('fetch wrapper passes unrelated and ordinary requests through untouched', async t => {
  const { audioPath, readMedia } = await fixture(t)
  let calls = 0
  const baseFetch = async () => { calls += 1; return new Response('ok') }
  const nativeFetch = createNativeMediaFetch(baseFetch, readMedia)
  const unrelated = new Request('https://example.com/v1/chat/completions', { method: 'POST', body: '{}' })
  await nativeFetch(unrelated)
  const otherModelBody = JSON.stringify({
    model: 'other-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: handle({ path: audioPath }) }] }],
  })
  await nativeFetch('https://tokensatu.cn/v1/chat/completions', { method: 'POST', body: otherModelBody })
  assert.equal(calls, 2)
})
