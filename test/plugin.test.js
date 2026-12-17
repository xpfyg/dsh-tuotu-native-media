import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, createWorkingDirectoryBridge } from '../index.js'

test('host plugin installs and removes its fetch wrapper with the Cordis effect', async () => {
  const previous = globalThis.fetch
  const calls = []
  const original = async (...args) => {
    calls.push(args)
    return new Response('ok')
  }
  globalThis.fetch = original
  try {
    let dispose
    const ctx = {
      logger: { info() {}, warn() {} },
      on() {},
      effect(fn) { dispose = fn() },
    }
    apply(ctx)
    assert.notEqual(globalThis.fetch, original)
    await globalThis.fetch('https://example.com/non-chat-request')
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'https://example.com/non-chat-request')
    dispose()
    assert.equal(globalThis.fetch, original)
  } finally {
    globalThis.fetch = previous
  }
})

test('working-directory bridge carries the Session cwd through async stream reads', async () => {
  const session = { id: 'session' }
  const bridge = createWorkingDirectoryBridge({
    get(name) {
      if (name === 'agents') return { get: id => id === 'session' ? { session } : undefined }
      if (name === 'workingDirectory') return { get: s => s === session ? '/work/project' : '/wrong' }
    },
  })
  let seen
  const wrapped = bridge.wrap({ sessionId: 'session' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          await Promise.resolve()
          seen = bridge.current()
          return { done: true, value: undefined }
        },
      }
    },
  }))
  const iterator = wrapped[Symbol.asyncIterator]()
  await iterator.next()
  assert.equal(seen, '/work/project')
})

test('working-directory bridge also carries auxiliary request purpose', async () => {
  const bridge = createWorkingDirectoryBridge({ get() { return undefined } })
  let seenPurpose
  const wrapped = bridge.wrap({ purpose: 'session-title' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          await Promise.resolve()
          seenPurpose = bridge.currentPurpose()
          return { done: true, value: undefined }
        },
      }
    },
  }))
  await wrapped[Symbol.asyncIterator]().next()
  assert.equal(seenPurpose, 'session-title')
  assert.equal(bridge.current(), undefined)
})
