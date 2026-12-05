# Denkar chatbot

Denkar is a responsive, single-workspace chat app powered by local open models. The Node.js server calls Ollama's local `/api/chat` endpoint; Ollama documents that local requests need no API key ([Ollama API](https://github.com/ollama/ollama/blob/main/docs/api/introduction.mdx)). The default model is Qwen3 4B, an Apache 2.0 open-weight model ([model page](https://ollama.com/library/qwen3%3A4b), [license](https://github.com/QwenLM/Qwen3)).

The app has no third-party Node runtime dependencies. It keeps the model endpoint and chat history on your machine; conversation history is saved in the current browser's local storage.

## Run locally on Windows

Install [Ollama for Windows](https://ollama.com/download/windows), open PowerShell, and download the default model:

```powershell
ollama pull qwen3:4b
```

Then start Denkar from this folder:

```powershell
npm start
```

Open <http://localhost:3000>. The app will show whether Ollama is running and whether the selected model is installed. If you want another Ollama model, change `OLLAMA_MODEL` in `.env`.

The Ollama endpoint defaults to `http://127.0.0.1:11434`. To change it, copy `.env.example` to `.env` and set `OLLAMA_BASE_URL` and `OLLAMA_MODEL`.

## Production deployment with Docker Compose

Copy `.env.example` to `.env`, then set a strong `CHAT_PASSWORD` and a random `CHAT_SESSION_SECRET` of at least 32 characters. Generate a secret with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Start Ollama and pull the model into its persistent volume:

```sh
docker compose up -d ollama
docker compose exec ollama ollama pull qwen3:4b
```

Then build and start Denkar:

```sh
docker compose up -d --build denkar
```

The app binds to `127.0.0.1:3000` on the host, while Ollama stays on the private Compose network. Put Denkar behind a TLS reverse proxy for remote use. The server requires the password and signing secret in production, sets Secure, HTTP-only, SameSite=Strict session cookies, checks request origins on writes, and applies request limits and per-process IP rate limits. Set `TRUST_PROXY=true` only if the trusted proxy overwrites `X-Forwarded-For`.

The container runs as the unprivileged Node user. Chat transcripts aren't written to the app server or its logs. Local inference can be slow on CPU-only hardware, and first use downloads about 2.5 GB of model files.

## Included

- Responsive chat UI with keyboard shortcuts, prompt suggestions, search, copy, export, and conversation deletion.
- Browser-local conversation history, with import from the previous Nova storage key.
- Local Ollama API calls with bounded conversation context, output size, request timeouts, and client cancellation.
- Request validation, structured logs without message content, browser security headers, login rate limits, and a production password gate.
- Health endpoint at `/healthz` and a container health check.

## Deployment boundaries

Denkar is designed for one private workspace. Sign-in uses one shared password, chat history belongs to the current browser, and rate limits are per app instance. A multi-user deployment needs individual accounts, server-side storage, and a shared rate limiter.
