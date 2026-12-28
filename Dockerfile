# QA Agent server image: web UI + headless Chromium. Settings and results live in /data (mount a volume).
# The base image already contains the browsers for this exact Playwright version (see package-lock.json).
FROM mcr.microsoft.com/playwright:v1.64.0-noble

WORKDIR /app
COPY package.json package-lock.json ./
# Dev dependencies are needed at runtime (tsx runs the TypeScript sources, @playwright/test drives the browser).
RUN npm ci && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
COPY ui ./ui
COPY features ./features
# The review of findings uses the same scripts as the Claude Code tester.
COPY .claude/skills/universal-qa-tester/scripts ./.claude/skills/universal-qa-tester/scripts

ENV QA_DATA_DIR=/data \
    SHOW_BROWSER=false \
    UI_SHARE=lan \
    UI_LOCAL_ADMIN=false \
    UI_PORT=4800 \
    HEADLESS=true

VOLUME /data
EXPOSE 4800
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:4800/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "src/ui-server.ts"]
