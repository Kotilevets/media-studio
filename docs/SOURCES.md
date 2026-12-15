# Upstream references checked on 2026-11-30

- Qwen model API and voice-prompt reuse: https://github.com/QwenLM/Qwen3-TTS
- Qwen dependencies (qwen-tts 0.1.1, transformers 4.57.3, accelerate 1.12.0): https://github.com/QwenLM/Qwen3-TTS/blob/main/pyproject.toml
- MCP v1 package used as requested (1.32.2): https://registry.npmjs.org/@modelcontextprotocol/sdk/latest
- Stateless Streamable HTTP example: https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/src/examples/server/simpleStatelessStreamableHttp.ts
- Playwright 1.65.1: https://registry.npmjs.org/playwright/latest
- Slidev export and playwright-chromium dependency: https://sli.dev/guide/exporting.html
- v2 CLI install path and save syntax: https://v2.video/
- HyperFrames local render CLI: https://github.com/heygen-com/hyperframes/blob/main/docs/packages/cli.mdx
- Optional explainroo (no model-fetch step in this build): https://github.com/vincentsch/explainroo
- Docker WSL2 GPU prerequisites: https://docs.docker.com/desktop/features/gpu/
- Skills: https://github.com/latent-spaces/brag (commit 06379432, 2026-11-15) and https://github.com/Rory-X/slidev-ppt-agent (commit a9cd4f13, 2026-04-27), reviewed and installed on 2026-12-02; details in `.agents/THIRD_PARTY.md`
- HyperFrames skills (`hyperframes`, `hyperframes-cli`, `media-use`): taken on 2026-12-03 from the npm package `hyperframes` 0.10.7 inside the studio image, without their scripts; details in `.agents/THIRD_PARTY.md`
- Claude Code MCP entries (the per-server `timeout` field, the 60-second wait for the first byte of an HTTP server, `claude mcp add-json` and `claude mcp get`): read on 2026-12-02 from the Claude Code 2.1.334 binary that the desktop app ships
- FFmpeg concat demuxer and compatible-stream requirements: https://ffmpeg.org/ffmpeg-formats.html#concat
- FFmpeg audio padding/trimming: https://ffmpeg.org/ffmpeg-filters.html#apad and https://ffmpeg.org/ffmpeg-filters.html#atrim
- qwen-tts 0.1.1 release files: https://pypi.org/project/qwen-tts/0.1.1/
- pip package-index/retry/timeout options and HTTPS verification: https://pip.pypa.io/en/stable/cli/pip/ and https://pip.pypa.io/en/stable/topics/https-certificates/
- Tsinghua PyPI mirror configuration: https://mirrors.tuna.tsinghua.edu.cn/help/pypi/

SDK v1 is the requested maintenance package; the newer split v2 SDK is not
silently substituted. The server creates a fresh server/transport per request.
Actual image builds and installed CLI help must still be checked on the target
WSL machine.
