# QA Agent: running it anywhere, with any AI provider

QA Agent is a normal Node.js web app. It does not need Claude Code, VS Code or any particular AI
company: you pick the AI provider in the app.

## 1. Choose an AI provider

Open QA Agent → **AI provider** (top right; admin only) → pick a provider → paste the key →
**Load models** → pick a model → **Test connection** → **Save**. It applies immediately.

| Provider | Cost | Notes |
|---|---|---|
| Anthropic Claude | paid | Best results for browser testing; reads PDFs natively. |
| Google Gemini | free tier | Key from aistudio.google.com. Tool calling and images supported. Good free choice. |
| Groq | free tier | Key from console.groq.com. Very fast. Pick a model that supports tool use. |
| OpenRouter | free models available | Key from openrouter.ai. Models ending in `:free` cost nothing (rate-limited). |
| Ollama / LM Studio | free, local | Runs on your own machine, no key, data never leaves it. Needs a capable PC (a GPU helps). |
| OpenAI, Mistral, DeepSeek, others | paid / cheap | Any OpenAI-compatible API works via "Other OpenAI-compatible API". |

What a model needs:

- **Browser test runs** need **tool (function) calling**. *Test connection* tells you whether the model does it.
- **Screenshots and design images** need **vision**. For text-only models untick *Model can see images*.
- **PDFs** are converted to text locally for every provider except Claude (scanned, image-only PDFs have no text).

Be realistic about free models: generating test cases works with most of them, but driving a real
browser through a multi-step workflow is hard, and small models often get lost or stop early.
Start with a short workflow and check the step-by-step log in the report. Free tiers also limit
requests per minute; QA Agent waits and retries automatically, so runs can be slower.

The same settings can be written by hand in `.env`:

```
AI_PROVIDER=openai                     # or anthropic
AI_BASE_URL=https://api.groq.com/openai/v1
AI_API_KEY=...
AI_MODEL=...
AI_VISION=true
AI_MAX_OUTPUT_TOKENS=8192
```

## 2. Run it on a PC (no Claude Code needed)

Requirements: Node.js 20 or newer.

```
npm install
npx playwright install chromium
npm run ui            # then open http://localhost:4800
```

On Windows the desktop **QA Agent** shortcut does the same.

## 3. Deploy it on a server (Docker)

Works on any Linux server or VM with Docker (an office server, AWS/Azure/GCP VM, DigitalOcean,
Hetzner, etc.). Plan for **2 GB RAM or more** (Chromium plus Node); very small free hosting tiers
are usually too small.

1. Copy the project folder to the server (without `node_modules` and `.qa`).
2. Create the settings file:
   ```
   mkdir data
   cp deploy/server.env.example data/.env
   ```
   Edit `data/.env`: set the team and admin passwords, and put your domain or server IP in `UI_HOSTS`.
3. Start it:
   ```
   docker compose up -d --build
   ```
4. Open `http://<server>:4800`, sign in with the **admin** password, then set up
   **Settings** (panel URLs and logins) and **AI provider**.

Everything QA Agent saves (settings, saved tasks, suites, reports) is in `./data` on the server.
Back that folder up. To update: copy the new code and run `docker compose up -d --build` again.

How a server install differs from a desktop one:

- The test browser runs **hidden**. The Live run panel still shows a screenshot of every step.
- Nobody is admin automatically. Everyone signs in with the team or admin password.
- Only host names listed in `UI_HOSTS` are answered. If you see "Unknown host name", add that name there.

### HTTPS

Put a reverse proxy in front (Caddy, nginx, Traefik, or your cloud's load balancer) that serves
HTTPS and forwards to port 4800. Then set `UI_TRUST_PROXY=true` in `data/.env` so sign-in lockouts
and secure cookies work per user. Example Caddyfile:

```
qa.example.com {
    reverse_proxy localhost:4800
}
```

### Using a local Ollama with Docker

Run Ollama on the host, then in **AI provider** choose *Ollama* and set the address to
`http://host.docker.internal:11434/v1` (docker-compose.yml already maps that name to the host).

## Security notes

- The apps under test must be reachable from the server, so a staging site behind an office VPN
  needs a server inside that network.
- Panel passwords and API keys are stored in `data/.env*` on the server; restrict access to that folder.
- Keep `UI_ACCESS_PASSWORD` and `UI_ADMIN_PASSWORD` long and different; only give the admin password
  to people who should change logins or the AI provider.
