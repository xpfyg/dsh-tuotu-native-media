import { AsyncLocalStorage } from 'node:async_hooks'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLocalMediaReader, createVerifiedMediaReader, createNativeMediaFetch } from './media.js'

const REGISTRY = Symbol.for('dsh-native-media.fetch-registry')

function installFetch(createHandler) {
  const globalObject = globalThis
  let registry = globalObject[REGISTRY]
  if (registry === undefined) {
    const originalFetch = globalObject.fetch
    const baseFetch = originalFetch.bind(globalObject)
    registry = {
      originalFetch,
      baseFetch,
      handlers: new Set(),
      dispatcher: (...args) => {
        const current = [...registry.handlers].at(-1)
        return current === undefined ? registry.baseFetch(...args) : current(...args)
      },
    }
    Object.defineProperty(globalObject, REGISTRY, {
      value: registry,
      configurable: true,
      enumerable: false,
      writable: false,
    })
    globalObject.fetch = registry.dispatcher
  }
  const handler = createHandler(registry.baseFetch)
  registry.handlers.add(handler)

  return () => {
    registry.handlers.delete(handler)
    if (registry.handlers.size > 0) return
    if (globalObject.fetch === registry.dispatcher) {
      globalObject.fetch = registry.originalFetch
    }
    if (globalObject[REGISTRY] === registry) delete globalObject[REGISTRY]
  }
}

export const inject = ['attachments']

/** Carry a Session's working directory from its LLM call to the fetch that sends it. */
export function createWorkingDirectoryBridge(ctx) {
  const storage = new AsyncLocalStorage()
  return {
    current: () => storage.getStore()?.cwd,
    currentPurpose: () => storage.getStore()?.purpose,
    wrap(options, next) {
      let cwd
      try {
        if (options.sessionId !== undefined) {
          const agent = ctx.get('agents')?.get(options.sessionId)
          cwd = agent === undefined ? undefined : ctx.get('workingDirectory')?.get(agent.session)
        }
      } catch {
        // A non-agent auxiliary call has no directory context; its absolute
        // media paths still work against the process fallback.
      }
      if (typeof cwd !== 'string' && options.purpose === undefined) return next()
      const request = { cwd, purpose: options.purpose }

      const source = next()[Symbol.asyncIterator]()
      return (async function* contextualStream() {
        let completed = false
        try {
          while (true) {
            const step = await storage.run(request, () => source.next())
            if (step.done === true) {
              completed = true
              return
            }
            yield step.value
          }
        } finally {
          if (!completed) await source.return?.()
        }
      })()
    },
  }
}

export function apply(ctx) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const readMedia = createVerifiedMediaReader(join(dshHome, 'attachments', 'v1'))
  const readLocalMedia = createLocalMediaReader()
  const directories = createWorkingDirectoryBridge(ctx)
  ctx.on('llm/stream', (options, next) => directories.wrap(options, next))
  ctx.effect(
    () => installFetch(baseFetch => createNativeMediaFetch(baseFetch, readMedia, {
      logger: ctx.logger,
      readLocalMedia,
      resolveCwd: directories.current,
      resolvePurpose: directories.currentPurpose,
    })),
    'native-media: OpenAI request conversion',
  )
}
