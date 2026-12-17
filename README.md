# dsh-tuotu-native-media

Native audio and video input plugin for full-modality models on Tuotu Relay (`tokensatu.cn`) in DeepSeek Harness (DSH).

DSH 内置的 `拓途中转站` 配置走 OpenAI Chat Completions 路由，普通文件会被转换成路径提示。本插件在发往 `tokensatu.cn` 的请求出口处，将用户消息中的音视频路径或已上传附件转换为模型可直接感知的原生多模态输入（`input_audio` / `video_url`），无需提前转写或抽帧。

## Features

- **Audio**: `MP3`, `WAV`, `M4A`, `AAC` → `input_audio` (raw Base64 for Ark / Coze / Seed models; `data:audio/...;base64,...` data URI for Qwen-Omni models)
- **Video**: `MP4`, `MOV`, `AVI` → `video_url` (`data:video/...;base64,...`)
- **Supported Models**: `coze-2-2-turbo`, `coze-2-2-turbo-261215`, `seed-2-2-turbo-261215`, `qwen3.5-omni-plus`, `qwen3.8-omni-flash`
- **Zero-upload Path Recognition**: Automatically resolves `@path`, `@"path with spaces"`, absolute paths, `./relative/path`, `~/path`, `file://` URLs, quoted/backticked paths, and Markdown links in `user` messages
- **Composer Media Button**: Adds an audio/video picker button to the left of the conversation input box
- **Safe & Narrow Scope**:
  - Only intercepts `POST https://tokensatu.cn/.../chat/completions` for allowlisted models
  - Enforces size limits (20 MiB audio / 40 MiB video) and verifies SHA-256 for DSH attachment store objects
  - Ignores auxiliary calls (e.g. session title generation, context compaction) and non-`user` messages

More details: [docs/DETAIL.md](./docs/DETAIL.md)

## Structure

- `index.js` — Host plugin entry: installs/cleans up the fetch wrapper and bridges Session working directory & call purpose
- `media.js` — Media validation, path extraction, model-specific content part conversion, and fetch interceptor
- `client.js` — Web client slot registering the audio/video picker button
- `cordis.patch.yml` — DSH Cordis bundle patch
- `locale/` — Chinese and English UI metadata & strings
- `test/` — Zero-dependency unit tests (`node:test`)

## Testing

```bash
node --test test/*.test.js
```
