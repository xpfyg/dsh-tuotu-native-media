window.__ModuleLoader__.load({
  id: '@local/dsh-tuotu-native-media',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'native-media'
    const ACCEPT = '.mp3,.wav,.m4a,.aac,.mp4,.mov,.avi,audio/mpeg,audio/wav,audio/mp4,audio/aac,video/mp4,video/quicktime,video/x-msvideo'
    const EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'mp4', 'mov', 'avi'])
    const DICTS = {
      en: {
        'composer.addMedia': 'Add audio or video for native understanding',
        'composer.unsupported': 'Choose MP3, WAV, M4A, AAC, MP4, MOV, or AVI files.',
        'composer.unavailable': 'The conversation upload channel is unavailable.',
        'composer.added': 'Media added. Wait for upload, then send with your question.',
      },
      zh: {
        'composer.addMedia': '添加音视频，让模型原生理解',
        'composer.unsupported': '请选择 MP3、WAV、M4A、AAC、MP4、MOV 或 AVI 文件。',
        'composer.unavailable': '当前会话不支持媒体上传。',
        'composer.added': '已添加媒体。等待上传完成后，连同你的问题一起发送。',
      },
    }

    function MediaButton(props) {
      const { sessionId, inputActions, useInput, useSession, useAccess } = props
      const input = useInput(snapshot => snapshot)
      const subagent = useSession(snapshot => snapshot.subagent)
      const removed = useSession(snapshot => snapshot.removed)
      const uploadAllowed = useAccess('fileUploads/upload') !== false
      const promptAllowed = useAccess('session/prompt') !== false
      const inputRef = React.useRef(null)
      const [notice, setNotice] = React.useState(null)
      const t = props.translate

      if (!sessionId || subagent !== null || removed || !uploadAllowed || !promptAllowed) return null
      const locked = ['adjudicating', 'submitting', 'sending'].includes(input?.phase ?? 'plain')
      const disabled = locked || inputActions === undefined

      const addFiles = files => {
        if (files.length === 0) return
        if (files.some(file => !EXTENSIONS.has(file.name.split('.').pop()?.toLowerCase() ?? ''))) {
          setNotice(t('composer.unsupported'))
          return
        }
        const conversation = props.conversation
        if (typeof conversation?.createDrafts !== 'function') {
          setNotice(t('composer.unavailable'))
          return
        }
        try {
          const drafts = conversation.createDrafts(sessionId, files, true)
          if (!inputActions.addAttachments(drafts.map(draft => draft.id))) {
            conversation.releaseDraftAttachments?.(drafts)
            setNotice(t('composer.unavailable'))
            return
          }
          setNotice(t('composer.added'))
        } catch (error) {
          setNotice(error instanceof Error ? error.message : t('composer.unavailable'))
        }
      }

      return h('span', { className: 'dsh-native-media-control' },
        h('style', null, `
          .dsh-native-media-control { display: inline-flex; align-items: center; margin-right: 4px; }
          .dsh-native-media-button {
            width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
            border: 0; border-radius: 7px; padding: 0; background: transparent;
            color: var(--dsw-alias-label-secondary); cursor: pointer;
          }
          .dsh-native-media-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
          .dsh-native-media-button:disabled { opacity: .45; cursor: default; }
          .dsh-native-media-notice { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
        `),
        h('input', {
          ref: inputRef,
          type: 'file',
          accept: ACCEPT,
          multiple: true,
          hidden: true,
          disabled,
          onChange: event => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            addFiles(files)
          },
        }),
        h('button', {
          type: 'button',
          className: 'dsh-native-media-button',
          title: t('composer.addMedia'),
          'aria-label': t('composer.addMedia'),
          disabled,
          onMouseDown: event => event.preventDefault(),
          onClick: () => inputRef.current?.click(),
        }, h('svg', {
          width: 17, height: 17, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true,
        },
        h('rect', { x: 2.25, y: 4.25, width: 10.5, height: 11.5, rx: 2, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M5.5 8.2L8.5 10L5.5 11.8V8.2Z', fill: 'currentColor' }),
        h('path', { d: 'M15 7V13M17.25 5.25V14.75', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))),
        h('span', { className: 'dsh-native-media-notice', role: 'status', 'aria-live': 'polite' }, notice ?? ''),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const disposers = [
          ctx.locale.register(NS, 'en', DICTS.en),
          ctx.locale.register(NS, 'zh', DICTS.zh),
        ]
        ctx.effect(() => () => {
          for (const dispose of disposers.reverse()) dispose()
        }, 'native-media: client dictionaries')

        const inject = () => ({
          translate: ctx.locale.bind(NS),
          conversation: ctx.get('conversation'),
        })
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'native-media',
          order: 20,
          inject,
        }, MediaButton))
      },
    }
  },
})
