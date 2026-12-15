# DSH Environment Setup Guide (for Cursor and teammates)

> **Purpose**: reproduce the DSH (DeepSeek Harness) environment the maintainer currently runs, so that another person can have Cursor read this file and configure the same setup.
> **Internal use only. Do not publish.**
> **All secrets, credentials and internal server addresses are replaced by `<placeholders>`.** Ask the maintainer for them, or generate your own.
> Written 2026-11-05. Paths use Windows syntax. `<HOME>` is your user directory (for example `C:\Users\<you>`), `<WS>` is your workspace root.

---

## 0. Instructions for Cursor

Add this file to the Cursor context (`@DSH_SETUP_GUIDE.en.md`) and ask: "Configure my machine following sections 2-7; stop and ask me for every `<placeholder>`."
Cursor should: create or edit the files listed in section 3, run the verification commands in section 8, and **never write a secret into a repository or echo it in the chat**.
Cursor must not: set `NODE_TLS_REJECT_UNAUTHORIZED=0` (see section 9), commit or push the DSH checkout, or start a second DSH Web server that competes for ports 3080/8099.

---

## 1. Current environment overview

| Item | Current value |
|---|---|
| DSH version | `0.2.1-rc.2` (`packages/boot/app-boot/package.json`) |
| DSH checkout | `<HOME>\deepseek-harness`, branch `feat/per-agent-model-routes` (official `dsh-v0.2.1-rc.2` plus 21 commits, HEAD `a2e96e0c49`); remotes: `origin` = `https://github.com/deepseek-ai/deepseek-harness`, `fork` = `https://github.com/demonsan/deepseek-harness` |
| Difference from official | Official rc.2 is fully contained. The branch adds 21 commits (about 77 files): per-teammate model routes and `replace_teammate` in `agent-team`, the subagent child-route allowlist in `tool-subagent`, provider error recovery and stalled-stream detection in `llm-pi-ai`/`llm-deepseek`, a sandbox temp-directory fix. Configuration syntax is the same as official. |
| Uncommitted local changes | A small patch in `packages/experimental/tool-agent-team/src/index.ts` plus its test (section 6); untracked `commons-remote.overlay.yml` |
| How it runs | `pnpm dsh web` in the checkout, equivalent to `node --import tsx/esm apps/cli/src/bin.ts web`; profile name `web` |
| Web address | `http://127.0.0.1:3080` (the same process also listens on `127.0.0.1:8099`, see section 7) |
| Node / pnpm / Python / git | Node `v24.20.0` (required `^22.19.0 \|\| >=24`), pnpm `11.28.5`, Python `3.14.7`, git `2.55` |
| User home config | `<HOME>\.dsh\` (home-level patch, plugins, credentials, overlays) |
| Profile directory | `<HOME>\.dsh\profiles\web\` (`cordis.patch.yml` holds the personal configuration) |
| Skills directory | `<HOME>\.agents\skills\` (junctions into the repository `skills\`) |
| Project repository | `<WS>\MI_Kernel_Agent` (contains `dsh_plugin\` and `skills\`) |

Configuration layering (later layers override earlier ones):

```
profile bundles (dsh.profile.bundles in package.json)
  -> <HOME>\.dsh\cordis.patch.yml               (home level, shared by all profiles)
  -> <HOME>\.dsh\profiles\web\cordis.patch.yml  (personal web profile, the main part of this guide)
  -> --patch <overlay.yml> given at start-up     (on-demand overlays)
```

`<HOME>\.dsh\profiles\web\cordis.yml` is just an empty array `[]`. **Do not edit it**; edit `cordis.patch.yml`.

---

## 2. Prerequisites

1. Install Node `>=24` (or `^22.19`), pnpm `11.x`, git, Python 3, PowerShell.
2. Clone DSH and install dependencies:
   ```powershell
   git clone https://github.com/demonsan/deepseek-harness <HOME>\deepseek-harness
   cd <HOME>\deepseek-harness
   git checkout feat/per-agent-model-routes     # match the maintainer; if you lack access, ask for a tarball
   pnpm install
   ```
3. Clone the project repository `MI_Kernel_Agent` to `<WS>\MI_Kernel_Agent` (ask the maintainer for the address and access).
4. Network: AMD internal network or VPN, able to reach `llm-api.amd.com` and `mcp-platform.amd.com`.
5. Secrets (request them; **never paste them into a chat**):
   - `<APIM_SUBSCRIPTION_KEY>`: the `Ocp-Apim-Subscription-Key` of the AMD LLM gateway.
   - Optional local inference server: address `<LOCAL_LLM_HOST>`, token `<LOCAL_LLM_TOKEN>`, and its self-signed CA file.

---

## 3. Files to create

| File | Purpose | Needed by |
|---|---|---|
| `<HOME>\.dsh\profiles\web\package.json` | Profile dependencies and bundles | everyone |
| `<HOME>\.dsh\profiles\web\pnpm-workspace.yaml` | pnpm workspace settings | everyone |
| `<HOME>\.dsh\profiles\web\cordis.patch.yml` | Plugins, models, subagents, UI | everyone |
| `<HOME>\.dsh\cordis.patch.yml` | Home level: Claude gateway bridge, optional self-signed CA | when using Claude models |
| `<HOME>\.dsh\plugins\claude-gateway-proxy.mjs` | Local bridge from the Anthropic protocol to the AMD gateway (Appendix A) | when using Claude models |
| `<HOME>\.dsh\plugins\local-ca-trust.mjs` | Trust an extra self-signed certificate (Appendix B) | only with the local inference server |
| `<HOME>\.agents\skills\*` | Junctions to the repository skills | when using the kernel loop |

### 3.1 `<HOME>\.dsh\profiles\web\package.json`

```json
{
  "name": "dsh-profile-web",
  "private": true,
  "dependencies": {
    "@deepseek-ai/dsh-client-ui-primitives": "^0.1.6-alpha.2",
    "@deepseek-ai/dsh-client-ui-slots": "^0.1.6-alpha.2",
    "@deepseek-ai/dsh-experimental-agent-team": "link:<HOME-forward-slash>/deepseek-harness/packages/experimental/agent-team",
    "@deepseek-ai/dsh-experimental-agent-team-profile": "^0.1.6-alpha.2",
    "@deepseek-ai/dsh-experimental-client-ui-agent-team": "link:<HOME-forward-slash>/deepseek-harness/packages/experimental/client-ui-agent-team",
    "@deepseek-ai/dsh-experimental-tool-agent-team": "link:<HOME-forward-slash>/deepseek-harness/packages/experimental/tool-agent-team",
    "@deepseek-ai/dsh-experimental-worktree": "link:<HOME-forward-slash>/deepseek-harness/packages/experimental/worktree",
    "dsh-better-sidebar": "^0.18.0"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app"
      ]
    }
  }
}
```

Write `<HOME-forward-slash>` as `C:/Users/<you>` (forward slashes). The four `link:` packages point at the local DSH checkout, so that path must exist.

### 3.2 `<HOME>\.dsh\profiles\web\pnpm-workspace.yaml`

```yaml
packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
allowBuilds:
  node-pty: true
minimumReleaseAgeExclude:
  - '@deepseek-ai/dsh-brand@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-client-ui-primitives@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-client-ui-slots@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-experimental-agent-team-profile@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-experimental-agent-team-web-profile@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-experimental-agent-team@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-experimental-client-ui-agent-team@0.1.6-alpha.2'
  - '@deepseek-ai/dsh-experimental-tool-agent-team@0.1.6-alpha.2'
```

Then run `pnpm install` in that directory.

### 3.3 `<HOME>\.agents\skills\` (skill junctions)

The methods in the repository are used by both DSH's skill mechanism and the plugin's `mi_skill` tool. Create directory junctions into the repository:

```powershell
$skills = "<HOME>\.agents\skills"; New-Item -ItemType Directory -Force $skills | Out-Null
foreach ($n in 'kernel-wiki','rocprof-report','mi355-profiling','mi450-spm-capture') {
  New-Item -ItemType Junction -Path "$skills\$n" -Target "<WS>\MI_Kernel_Agent\skills\$n"
}
```

The `gpu-lock` skill is **not in the repository**; it documents cooperative mutual exclusion on shared GPU nodes. Ask the maintainer for it and place it in `<HOME>\.agents\skills\gpu-lock\` as a normal directory.

---

## 4. Main configuration: `<HOME>\.dsh\profiles\web\cordis.patch.yml`

This is a YAML array whose items are loader patch entries. The blocks below go **into the same file**; every top-level entry starts with `- `.

### 4.1 MCP servers (optional)

```yaml
# AMD internal web search (no auth; needs the internal network)
- insert:
    - id: mcp-client-commons-remote
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: streamable-http
        serverName: commons_remote
        url: https://mcp-platform.amd.com/mcp/commons_remote/
        headers: {}
        toolCallTimeoutMs: 120000
        failOnStartupError: false
        reconnect:
          enabled: true
          initialDelayMs: 2000
          maxDelayMs: 60000
          maxAttempts: 1000000

# Local knowledge-graph memory (first run `npm i -g @modelcontextprotocol/server-memory`; command name mcp-server-memory)
- insert:
    - id: memory-mcp-reference
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: reference_memory
        transport: stdio
        command: mcp-server-memory
        cwd: !!js process.cwd()
        env:
          MEMORY_FILE_PATH: !!js >-
            process.env.MEMORY_FILE_PATH?.trim() ||
            process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').homedir(),
            '.dsh-mcp-reference-memory.jsonl')
```

### 4.2 Agent Team, worktree and the MI Kernel plugin

```yaml
- insert:
    - name: '@deepseek-ai/dsh-experimental-agent-team'
    - name: '@deepseek-ai/dsh-experimental-tool-agent-team'
    - name: '@deepseek-ai/dsh-experimental-client-ui-agent-team'

# DSH git worktree service (sandboxed git, hooks/filters disabled). Only the service is mounted,
# not the model-facing create_worktree tool.
- insert:
    - id: worktree
      name: '@deepseek-ai/dsh-experimental-worktree'
      config:
        directory: worktrees

# MI Kernel single-loop plugin. `name` must be the absolute path of index.mjs (forward slashes).
- insert:
    - id: mi-kernel-team
      name: '<WS-forward-slash>/MI_Kernel_Agent/dsh_plugin/index.mjs'
      config:
        kernelWikiRoot: '<WS-forward-slash>/MI_Kernel_Agent/skills/kernel-wiki'
        skillsRoot: '<WS-forward-slash>/MI_Kernel_Agent/skills'
        autoDispatch: true
        enforceWriteScopes: true
        teammateMessages: lead-only
        maxDebugRounds: 2
        # The following three are defaults; change only if needed:
        # autoAdvance: true                 # optimize -> verify -> settle -> next model, automatically
        # requireOptimizerRotation: true    # a different model every round
        # requireSkillReceipts: true        # optimizers/verifiers must load skills themselves
        # maxActiveWorkers: 6
        # integrationRepos: []              # absolute paths of the stage-2 aiter/ATOM checkouts; empty disables that gate
        # excludeRootSessionIds: ['<root session id the plugin must never touch>']
```

Notes:
- The maintainer's machine currently mounts a **runtime copy** inside a task directory (`<WS>/MI455_QSA_QKV_FUSION/records/runtime/mi-plugin-current/index.mjs`) to pin one long task to one plugin version. **Everyone else should mount `dsh_plugin/index.mjs` from the repository.**
- All plugin options, behaviour and tests are documented in the repository: `dsh_plugin/README.md` and `docs/fixed-round-loop.md`.
- After changing plugin code you must **restart DSH Web** (section 8).

### 4.3 Subagents and model selection

```yaml
# Allowlist of models a subagent may use (provider/model must match the providers and model ids in section 5).
- insert:
    - id: subagent-model-selection-settings
      name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
      config:
        enabled: true
        allowedModels:
          - { provider: amd-claude-opus-5,   model: claude-opus-5 }
          - { provider: amd-claude-opus-5.5, model: claude-opus-5.5 }
          - { provider: amd-claude-sonnet-5.5, model: claude-sonnet-5.5 }
          - { provider: amd-gpt-6-luna,      model: gpt-6-luna }
          - { provider: amd-gpt-6-sol,       model: gpt-6-sol }
          - { provider: amd-gpt-6.1-sol,     model: gpt-6.1-sol }
          - { provider: amd-deepseek-v4.1-flash, model: DeepSeek-V4.1-Flash }
          - { provider: amd-gpt-5.6-terra,   model: gpt-5.6-terra }
          - { provider: amd-gpt-6-astra-responses, model: gpt-6-astra }
          - { provider: amd-gpt-5.5,         model: gpt-5.5 }
          # Add these only if the local inference server is configured:
          # - { provider: local-glm-5.3, model: glm-5.3 }
          # - { provider: amd-glm-5.3-flash, model: GLM-5.3-Flash }
          # - { provider: local-kimi-k3, model: moonshotai/Kimi-K3 }
          # - { provider: local-deepseek-v4.1-flash, model: deepseek-ai/DeepSeek-V4.1-Flash }

- id: tool-subagent
  config:
    provider: spawn
    toolName: subagent
    modelSelectionSettings: true

# Parallel fan-out: maxDepth 2 = Lead(0) -> optimizer/teammate(1) -> its subagents(2)
- id: subagent
  config:
    maxDepth: 2
    maxActiveSubagents: 40
- id: jobs
  config:
    maxConcurrentJobsPerOwner: 32
- id: code-runtime
  config:
    maxWallMs: 7200000
```

**Model rotation requirement**: the MI kernel "a different model every round" feature only uses routes from `allowedModels`, and needs at least two **actually different** models. Different endpoints or aliases of one model do not count, so the allowlist must contain at least two models from different families.

### 4.4 UI and default model

```yaml
- id: better-sidebar
  disabled: true
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: dark
- id: locale
  name: "@deepseek-ai/dsh-client-locale"
  config:
    preference: en          # or zh
- id: ui-conversation
  name: "@deepseek-ai/dsh-client-ui-conversation"
  config:
    busyEnter: queue

# Default model for new sessions (change to a provider/model you can use)
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: amd-gpt-6.1-sol
    model: gpt-6.1-sol
    reasoningEffort: max
```

---

## 5. LLM provider configuration (the `llm-pi-ai` block)

Also goes into the profile `cordis.patch.yml` as one `- id: llm-pi-ai` entry. **Every header value below is a placeholder you must fill in.**

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      # ---------- AMD gateway: OpenAI Responses protocol (GPT family) ----------
      amd-gpt-6.1-sol:
        displayName: AMD Gateway · GPT-6.1 Sol
        api: openai-responses
        streamIdleTimeoutMs: 180000
        baseURL: https://llm-api.amd.com/openai
        headers:
          Authorization: "Bearer placeholder"          # pi-ai requires a key header; any placeholder value works
          Ocp-Apim-Subscription-Key: "<APIM_SUBSCRIPTION_KEY>"
        reasoning: xhigh
        models:
          - id: gpt-6.1-sol
            name: GPT-6.1 Sol
            contextWindow: 1050000
            maxTokens: 128000
            input: [text, image]
            reasoningEfforts: { off: low, minimal: low, low: low, medium: medium, high: high, xhigh: xhigh, max: max }
      # Same shape for: amd-gpt-6-sol (gpt-6-sol), amd-gpt-6-luna (gpt-6-luna, reasoning: max),
      # amd-gpt-5.5 (gpt-5.5), amd-gpt-6-astra-responses (gpt-6-astra, requestsPerSecond: 10).
      # They all use baseURL https://llm-api.amd.com/openai; only the model id and displayName differ.

      # ---------- AMD gateway: OpenAI chat/completions protocol ----------
      amd-gpt-5.6-terra:
        displayName: AMD Gateway · GPT-5.6 Terra
        api: openai-completions
        streamIdleTimeoutMs: 180000
        baseURL: https://llm-api.amd.com/openai/deployments/gpt-5.6-terra
        headers:
          Authorization: "Bearer placeholder"
          Ocp-Apim-Subscription-Key: "<APIM_SUBSCRIPTION_KEY>"
        models:
          - id: gpt-5.6-terra
            contextWindow: 1050000
            maxTokens: 128000
            input: [text, image]
            reasoningEfforts: { off: none, minimal: low, low: low, medium: medium, high: high, xhigh: xhigh, max: max }
      amd-deepseek-v4.1-flash:
        displayName: AMD Gateway · DeepSeek-V4.1-Flash
        api: openai-completions
        streamIdleTimeoutMs: 180000
        baseURL: https://llm-api.amd.com/openai/deployments/DeepSeek-V4.1-Flash
        headers:
          Authorization: "Bearer placeholder"
          Ocp-Apim-Subscription-Key: "<APIM_SUBSCRIPTION_KEY>"
        models:
          - id: DeepSeek-V4.1-Flash
            contextWindow: 1000000
            maxTokens: 384000
            input: [text]

      # ---------- AMD gateway: Claude (through the local bridge, see section 7 / Appendix A) ----------
      amd-claude-opus-5.5:
        displayName: AMD Gateway · Claude Opus 5.5
        api: anthropic-messages
        streamIdleTimeoutMs: 180000
        baseURL: http://127.0.0.1:8099                 # points at the claude-gateway-proxy plugin
        headers:
          Authorization: "Bearer placeholder"
          Ocp-Apim-Subscription-Key: "<APIM_SUBSCRIPTION_KEY>"
        reasoning: xhigh
        compat:
          forceAdaptiveThinking: true
        models:
          - id: claude-opus-5.5
            contextWindow: 1000000
            maxTokens: 128000
            input: [text, image]
            reasoningEfforts: { minimal: low, low: low, medium: medium, high: high, xhigh: xhigh, max: max }
      # Same shape for amd-claude-opus-5 (claude-opus-5) and amd-claude-sonnet-5.5 (claude-sonnet-5.5).

      # ---------- AMD gateway on-prem route: GLM-5.3-Flash ----------
      # Note: the chat endpoint is /onprem/chat/completions (no /v1 segment). Both the Authorization and the
      # Ocp-Apim headers are required: with only one of them you get a 401 or pi-ai fails with "No API key for provider".
      amd-glm-5.3-flash:
        displayName: AMD Gateway · GLM-5.3-Flash
        api: openai-completions
        streamIdleTimeoutMs: 180000
        baseURL: https://llm-api.amd.com/onprem
        headers:
          Authorization: "Bearer placeholder"
          Ocp-Apim-Subscription-Key: "<APIM_SUBSCRIPTION_KEY>"
        reasoning: max
        compat:
          thinkingFormat: zai
          supportsReasoningEffort: true
        models:
          - id: GLM-5.3-Flash
            contextWindow: 1000000
            maxTokens: 128000
            input: [text]
            reasoningEfforts: { off: none, minimal: minimal, low: low, medium: medium, high: high, xhigh: xhigh, max: max }

      # ---------- Local inference server (optional; self-signed certificate, needs the CA-trust plugin in Appendix B) ----------
      # Ask the maintainer for <LOCAL_LLM_HOST>; the same server also serves GLM-5.3 and Kimi-K3.
      local-deepseek-v4.1-flash:
        displayName: Local DeepSeek V4.1 Flash
        api: openai-completions
        streamIdleTimeoutMs: 180000
        baseURL: https://<LOCAL_LLM_HOST>/v1
        headers:
          Authorization: "Bearer <LOCAL_LLM_TOKEN>"
        reasoning: max
        compat:
          supportsDeveloperRole: false       # required: requests that carry tools return 500 for the developer role
        models:
          - id: deepseek-ai/DeepSeek-V4.1-Flash     # case sensitive; /v1/models does not list it
            name: DeepSeek V4.1 Flash
            contextWindow: 1048576
            maxTokens: 384000
            input: [text]
            reasoningEfforts: { off: none, minimal: minimal, low: low, medium: medium, high: high, xhigh: xhigh, max: max }
      # local-glm-5.3 (id glm-5.3, maxTokens 65536) and local-kimi-k3 (id moonshotai/Kimi-K3,
      # compat: { requiresToolResultName: true, supportsDeveloperRole: false }) are written the same way.
```

**Known pitfalls (measured by the maintainer)**:
- The `anthropic-messages` adapter always posts to `<baseURL>/v1/messages`, while the AMD gateway serves Claude at `/AnthropicVertex/deployments/<model>/chat/completions`, so the local bridge (Appendix A) is mandatory.
- DSH compaction thresholds are computed from `contextWindow - maxTokens`; the larger `maxTokens` is, the earlier a session compacts.
- The local DeepSeek server has a total context limit of 1,048,576 tokens (input plus output); the `maxTokens` parameter has no separate cap.
- `NODE_EXTRA_CA_CERTS` only works if the terminal that launched DSH exported it; the plugin in Appendix B avoids that pitfall.

---

## 6. Local patch in the DSH checkout

The maintainer's checkout has one small uncommitted change in `teammateRoute` in `packages/experimental/tool-agent-team/src/index.ts`:

```ts
// Strict tool schemas may fill an omitted optional string with ''. Treat
// only that empty filler as absent; non-empty unsupported efforts still fail.
const reasoningEffort = args.reasoning_effort === '' ? undefined : args.reasoning_effort
```

Effect: strict tool schemas can fill an optional string with an empty string, which made a teammate's reasoning effort look invalid. **Without this patch, creating a teammate with an empty effort may fail.** Add the line manually if your checkout lacks it.

---

## 7. Home-level configuration: `<HOME>\.dsh\cordis.patch.yml`

Applies to every profile. It loads two local plugins (contents in the appendices):

```yaml
# Only needed with the local inference server (self-signed certificate); must come first.
- insert:
    - id: local-ca-trust
      name: 'file:///<HOME-forward-slash>/.dsh/plugins/local-ca-trust.mjs'
      config:
        certs:
          - <HOME>\.dsh\<local-ca>.pem     # ask the maintainer for the server's CA / self-signed certificate

# Required when using Claude routes: starts the local bridge on 127.0.0.1:8099.
- insert:
    - id: claude-gateway-proxy
      name: 'file:///<HOME-forward-slash>/.dsh/plugins/claude-gateway-proxy.mjs'
```

If a second DSH instance is started, it skips listening because port 8099 is already taken (the bridge plugin handles `EADDRINUSE`).

### On-demand overlays (not resident; loaded with `--patch`)

| File | Purpose | How to start |
|---|---|---|
| `commons-remote.overlay.yml` | Load only the commons_remote MCP | `pnpm dsh web --patch <path>` |
| `markitdown.overlay.yml` | Local markitdown MCP (Python venv; slower start-up) | `pnpm dsh web --patch <HOME>\.dsh\markitdown.overlay.yml` |
| `mixxx-spec.overlay.yml` | AMD internal-documentation Graph RAG MCP | Needs VPN and LDAP group access. **Generate the credential yourself and never hand it to anyone or any AI.** Rate limit: 20 requests per minute |

Never put an overlay's `Authorization` value into a shared file.

---

## 8. Start-up and verification

```powershell
# 1) Start (in the DSH checkout directory)
cd <HOME>\deepseek-harness
pnpm dsh web                 # same as: node --import tsx/esm apps/cli/src/bin.ts web ; options: --port 3080 --no-open
```

Open `http://127.0.0.1:3080`. Checklist:

1. When using Claude, the console prints `[claude-gateway-proxy] http://127.0.0.1:8099/v1/messages -> llm-api.amd.com ...`.
2. The providers from section 5 appear in the model picker, and a cheap model answers a one-line prompt.
3. Ask an agent to call `subagent` with an allowlisted model; it starts successfully.
4. If the MI plugin is mounted: in a new session `mi_loop status` returns `{"initialized": false, ...}`, which means the plugin is loaded; `mi_wiki` searches by architecture, and a page from another architecture is refused.
5. MI plugin offline tests (no GPU needed):
   ```powershell
   cd <WS>\MI_Kernel_Agent\dsh_plugin
   npm test                  # unit tests
   cd <WS>\MI_Kernel_Agent
   powershell -NoProfile -ExecutionPolicy Bypass -File dsh_plugin\tests\run-dsh-integration.ps1 -DshCheckout <HOME>\deepseek-harness
   ```

**Restart rule**: after changing `cordis.patch.yml` or a plugin `.mjs`, restart `pnpm dsh web`; do not start another instance next to a running one.

### Shortest path to use the MI kernel single loop

1. Start the session with the template in `prompts/kernel-loop-single.md`; the first line contains `MI-INTAKE MI-SINGLE-LOOP`.
2. The agent does intake only (including the model table and the perftest performance basis of section 2c). After you confirm, send `MI-G0G1-APPROVED: <exact revisions>`.
3. Once the functional kernel passes G2 the agent calls `mi_loop init`; the plugin creates the goal, starts the first optimizer, and then verification, settlement and model switching run automatically.
4. After a DSH restart the goal is disarmed; send an explicit "continue" or `MI-LOOP-RESUME` to resume.

---

## 9. Security notes

- **Do not copy `NODE_TLS_REJECT_UNAUTHORIZED=0`** from the maintainer's machine. It disables TLS verification for every upstream. For certificate problems use the `local-ca-trust` plugin or `NODE_EXTRA_CA_CERTS`.
- Keep secrets only in the `headers` of your own local `cordis.patch.yml`. Do not commit that file, paste it into a chat, or place it on a shared drive.
- `<HOME>\.dsh\.credentials.yaml` holds the Web browser-session credential; every machine generates its own, never copy it.
- Internal server addresses (the local inference server, the Graph RAG server) and the AMD gateway subscription key are internal information.
- Any GPU command on a shared GPU node must go through `gpu-lock`; the DSH configuration itself does not run GPU jobs.

---

## 10. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Claude model returns 404 or connection refused | The bridge plugin is not loaded or the port is taken | Check the start-up log for `[claude-gateway-proxy]`; make sure only one DSH instance runs |
| `No API key for provider` | The provider has no `Authorization` header | Add a placeholder `Authorization` even if authentication uses `Ocp-Apim-Subscription-Key` |
| `self-signed certificate` | The local server certificate is not trusted | Configure `local-ca-trust` with the CA file |
| Local DeepSeek request with tools returns 500 `Unknown role: developer` | Missing `supportsDeveloperRole: false` | Add it under that provider's `compat` |
| Creating a teammate fails with an invalid reasoning effort | The checkout lacks the section 6 patch | Add that one line |
| `mi_loop` tool is missing | Plugin not mounted or DSH not restarted | Check that `name` is an absolute path with forward slashes, then restart |
| Model rotation fails to start | Fewer than two actually different models in the allowlist | Add models to `allowedModels` and confirm them in the intake model table |
| `skill` cannot find kernel-wiki | The `.agents\skills` junction is missing | Create it as in section 3.3 |

---

## Appendix A: `<HOME>\.dsh\plugins\claude-gateway-proxy.mjs`

```js
// Claude gateway proxy for DSH (AMD LLM gateway).
// pi-ai's anthropic-messages adapter posts to <baseURL>/v1/messages, but the AMD gateway serves
// Claude at /AnthropicVertex/deployments/<model>/chat/completions (Anthropic Messages protocol).
// This plugin listens on 127.0.0.1:8099/v1/messages and forwards the request verbatim, including the
// caller's headers (so the Ocp-Apim-Subscription-Key from the provider config is what authenticates).
import http from 'node:http'

const PORT = 8099
const UPSTREAM_HOST = 'llm-api.amd.com'
const DEPLOYMENTS = {
  'claude-opus-5': 'Claude-Opus-5',
  'claude-opus-5.5': 'Claude-Opus-5.5',
  'claude-sonnet-5.5': 'Claude-Sonnet-5.5',
}
const DEFAULT_DEPLOYMENT = DEPLOYMENTS['claude-opus-5']
const upstreamFor = (model) =>
  `https://${UPSTREAM_HOST}/AnthropicVertex/deployments/${DEPLOYMENTS[model] ?? DEFAULT_DEPLOYMENT}/chat/completions`

export default function apply(ctx) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `not proxied: ${req.method} ${req.url}` } }))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    let model
    try { model = JSON.parse(body.toString('utf8')).model } catch { /* fall back */ }
    const upstreamUrl = upstreamFor(model)
    const headers = { ...req.headers, host: UPSTREAM_HOST }
    headers['content-length'] = String(body.length)
    const abort = new AbortController()
    req.on('close', () => abort.abort())
    try {
      const upstream = await fetch(upstreamUrl, { method: 'POST', headers, body, signal: abort.signal })
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers))
      if (upstream.body) {
        const reader = upstream.body.getReader()
        const pump = () => reader.read().then(({ done, value }) => {
          if (done) { res.end(); return }
          res.write(value)
          pump()
        }).catch(() => res.end())
        pump()
      } else {
        res.end()
      }
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `claude gateway proxy: ${err.message}` } }))
    }
  })

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[claude-gateway-proxy] port ${PORT} already serving; assuming an existing instance`)
    } else {
      console.error(`[claude-gateway-proxy] ${err.message}`)
    }
  })

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[claude-gateway-proxy] http://127.0.0.1:${PORT}/v1/messages -> ${UPSTREAM_HOST} deployments: ${Object.values(DEPLOYMENTS).join(', ')}`)
  })

  ctx.effect(() => () => { server.close() })
}
```

To add a new Claude model, add a "model id -> gateway deployment name" entry to `DEPLOYMENTS`. The bridge listens on `127.0.0.1` only and is not exposed externally.

## Appendix B: `<HOME>\.dsh\plugins\local-ca-trust.mjs` (only for the local inference server)

```js
// Trust extra local CA / self-signed certificates inside the DSH host process, without disabling verification.
// Requires Node >= 22.15 / 24 (tls.setDefaultCACertificates). Certificates are ADDED to the system store.
import fs from 'node:fs'
import tls from 'node:tls'

export const name = 'local-ca-trust'

export default function apply(ctx, config) {
  const paths = Array.isArray(config?.certs) ? config.certs : []
  if (paths.length === 0) return
  if (typeof tls.setDefaultCACertificates !== 'function' || typeof tls.getCACertificates !== 'function') {
    ctx.logger?.warn?.(`local-ca-trust: this Node (${process.version}) has no tls.setDefaultCACertificates; skipping`)
    return
  }
  const pems = []
  for (const path of paths) {
    try {
      const pem = fs.readFileSync(path, 'utf8')
      if (!pem.includes('BEGIN CERTIFICATE')) throw new Error('not a PEM certificate')
      pems.push(pem)
    } catch (error) {
      ctx.logger?.warn?.(`local-ca-trust: skipped "${path}": ${error.message}`)
    }
  }
  if (pems.length === 0) return
  const system = tls.getCACertificates()
  const previous = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...system, ...pems])
  ctx.logger?.info?.(`local-ca-trust: trusting ${pems.length} extra certificate(s)`)
  ctx.effect?.(() => () => {
    try { tls.setDefaultCACertificates(previous) }
    catch (error) { ctx.logger?.warn?.(`local-ca-trust: could not restore the default store: ${error.message}`) }
  })
}
```

(Compared with the maintainer's original file, the hard-coded personal default certificate path was removed; only `config.certs` is used.)

## Appendix C: one-shot check script (Cursor can run it)

```powershell
$home_ = $env:USERPROFILE; $dsh = "$home_\deepseek-harness"; $prof = "$home_\.dsh\profiles\web"
"node:  $(node -v)"; "pnpm:  $(pnpm -v)"; "python: $(python --version)"
"DSH version: $((Get-Content "$dsh\packages\boot\app-boot\package.json" -Raw | ConvertFrom-Json).version)"
foreach ($f in "$prof\package.json","$prof\pnpm-workspace.yaml","$prof\cordis.patch.yml","$home_\.dsh\cordis.patch.yml","$home_\.dsh\plugins\claude-gateway-proxy.mjs") {
  "{0,-8} {1}" -f $(if (Test-Path $f) {'OK'} else {'MISSING'}), $f
}
Get-ChildItem "$home_\.agents\skills" -Force -ErrorAction SilentlyContinue | ForEach-Object { "skill: $($_.Name) -> $($_.Target)" }
"insecure TLS env set: $([Environment]::GetEnvironmentVariable('NODE_TLS_REJECT_UNAUTHORIZED','User'))   (should be empty)"
Select-String -Path "$prof\cordis.patch.yml" -Pattern '<APIM_SUBSCRIPTION_KEY>|<LOCAL_LLM' -Quiet | ForEach-Object { if ($_) { "WARNING: unreplaced placeholders remain" } }
```
