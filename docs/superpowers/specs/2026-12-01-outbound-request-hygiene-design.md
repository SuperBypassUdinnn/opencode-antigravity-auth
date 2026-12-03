# Outbound Request Hygiene and Protocol Consistency Design

- **Date**: 2026-12-01
- **Repository**: `opencode-antigravity-auth`
- **Status**: Draft for user review

## 1. Overview and Scope

An internal codebase audit of `opencode-antigravity-auth` identified multiple outbound protocol inconsistencies and host-metadata leaks across HTTP headers, system instructions, request envelopes, and control-plane endpoints. These inconsistencies expose host client identifiers (such as `x-opencode-*` headers, `X-Opencode-Client: cli`, unneutralized `"You are an AI agent running in OpenCode..."` prompts, proxy boilerplate wording, and composite `sessionId` strings) to upstream Google Cloud Code and OAuth endpoints.

This specification defines a cohesive architecture for **outbound request hygiene and protocol consistency** across V1 (`src/plugin.ts`), V2 (`src/v2.ts`), request preparation (`src/plugin/request.ts`), quota checks (`src/plugin/quota.ts`), search (`src/plugin/search.ts`), and OAuth/token flows (`src/antigravity/oauth.ts`, `src/plugin/token.ts`).

### Goals

1. Enforce a strict outbound HTTP header allowlist on Antigravity content, search, and quota requests so host-injected `x-opencode-*`, `x-session-*`, and non-standard SDK headers are never forwarded.
2. Remove the hardcoded `"X-Opencode-Client": "cli"` header from `fetchUserQuotaSummary()` and standardize OAuth/token `User-Agent` headers.
3. Expand `sanitizeCompetingClientFingerprints()` within `systemInstruction` (both string and `parts[]` shapes) to neutralize OpenCode identity claims, harness labels, and `tools.<client>` namespaces while preserving real filesystem paths, `contents[]` messages, and tool definitions.
4. Neutralize proxy-identifying boilerplate wording in `CLAUDE_TOOL_SYSTEM_INSTRUCTION` and `CLAUDE_DESCRIPTION_PROMPT` while keeping `claude_tool_hardening` active and effective.
5. Normalize request envelopes across `isWrapped`, `isImageModel`, and `search.ts`, decouple internal `signatureSessionKey` from opaque wire `request.sessionId`, and standardize on `ANTIGRAVITY_DEFAULT_PROJECT_ID` (`"rising-fact-p41fc"`).
6. Gate automatic `cloudcode-pa` (`fetchGeminiCliQuota`) sweeps behind `quota_fallback`, refresh Hub fallback constants to `2.36.0`, and remove ineffective runtime `regenerateAccountFingerprint()` calls while keeping storage backward compatibility.

### Non-Goals and Out-of-Scope

- Runtime TLS (JA3/JA4) or HTTP/2 frame emulation below Node/Bun `fetch()`.
- Multi-account IP correlation mitigation or rate-limit evasion heuristics.
- Fabricating cryptographic client attestations or modifying functional protocol markers required by upstream validation (`_placeholder`, `tool-call-N`, `SKIP_THOUGHT_SIGNATURE`, and `os_type=darwin; arch=arm64` tied to the macOS ARM64 Hub manifest).

## 2. Component Architecture

### 2.1 Strict Outbound Header Allowlist (`src/plugin/request.ts`, `src/v2.ts`, `src/plugin/quota.ts`)

Currently, `prepareAntigravityRequest()` constructs `new Headers(init?.headers ?? {})` and only deletes `x-api-key`, `x-goog-api-key`, and `x-goog-user-project`. All host headers (`x-opencode-client`, `x-opencode-project`, `x-opencode-session`, `x-opencode-session-id`, `x-opencode-parent-session-id`, `x-session-affinity`, `x-session-id`, `x-parent-session-id`) pass through to upstream, and `request.ts` adds `anthropic-beta: interleaved-thinking-2025-05-14`.

**Design:**
- Replace the selective deletion in `prepareAntigravityRequest()` with an explicit outbound header allowlist (`buildCleanOutboundHeaders()`):
  - **`antigravity` style**: keep only `authorization` (set to `Bearer ${accessToken}`), `content-type` (default `"application/json"` when body is present), `accept` (set to `"text/event-stream"` when `streaming` is true), and `user-agent` (set to `getAntigravityUserAgent()`). Drop all other inherited headers, including `x-opencode-*`, `x-session-*`, `x-parent-session-id`, `anthropic-beta`, `x-api-key`, `x-goog-api-key`, `x-goog-user-project`, and any `X-Goog-Api-Client` / `Client-Metadata` headers.
  - **`gemini-cli` style**: keep the same base allowlist (`authorization`, `content-type`, `accept`) plus the three `GEMINI_CLI_HEADERS` (`User-Agent`, `X-Goog-Api-Client`, `Client-Metadata`).
  - **Non-model-action `generativelanguage` URLs**: still strip `x-api-key`, `x-goog-api-key`, `x-goog-user-project`, and all `x-opencode-*` / `x-session-*` headers if forwarded.
- In `src/v2.ts` (`scopedFetch` / `transport.fetch`), ensure the `Request` constructed for outbound dispatch does not re-attach stripped headers (already true when `prepared.init.headers` is passed to `new Request(input, init)` as long as `input` is a URL string; if `input` is ever a `Request`, pass cleaned headers explicitly).
- In `src/plugin/quota.ts:321` (`fetchUserQuotaSummary`), remove `"X-Opencode-Client": "cli"` so the request sends only `Authorization`, `Content-Type`, and `User-Agent: getAntigravityUserAgent()`.

### 2.2 OAuth and Token Refresh `User-Agent` Alignment (`src/antigravity/oauth.ts`, `src/plugin/token.ts`, `src/constants.ts`)

Currently, `oauth.ts` sends `GEMINI_CLI_HEADERS["User-Agent"]` (`google-api-nodejs-client/9.15.1`) to `oauth2.googleapis.com/token` and `googleapis.com/oauth2/v1/userinfo`, while `token.ts` (`requestAccessToken`) sets no `User-Agent` header (exposing runtime `Bun/...` or `node` fetch defaults).

**Design:**
- Standardize both `oauth.ts` (`exchangeAntigravity` token exchange and userinfo calls) and `token.ts` (`requestAccessToken`) to send `"User-Agent": ANTIGRAVITY_NODE_API_CLIENT` (`"google-api-nodejs-client/10.3.0"` from `src/constants.ts:90`).
- Keep `loadManagedProject` (`User-Agent: getAntigravityUserAgent()`) and `onboardManagedProject` (`User-Agent: getAntigravityOnboardUserAgent()`, `X-Goog-Api-Client: ANTIGRAVITY_GOOG_API_CLIENT`) in `src/plugin/project.ts` consistent with the Hub control-plane profile.

### 2.3 System Instruction Sanitization Boundary (`src/plugin/request.ts`)

Currently, `sanitizeCompetingClientFingerprints()` only matches `/tools\.opencode\b/gi` and `/you are (?:an? )?(?:opencode|claude code|claude-code)\b/gi` inside `systemInstruction.parts[].text`. This misses `"You are an AI agent running in OpenCode, a coding agent harness..."`, `<available_skills>` OpenCode labels, `# Harness` OpenCode descriptions, and string-typed `systemInstruction`.

**Design:**
- **Scope**: Restrict sanitization to `systemInstruction` only (both top-level `payload.systemInstruction` and wrapped `payload.request.systemInstruction`), supporting both `string` values and `{ parts: Array<{ text?: unknown }> }`. Never mutate `contents[]` (user messages, file contents, tool outputs) or `tools[].functionDeclarations[].description` so coding tasks in OpenCode repositories remain intact.
- **Granularity (Identity & Harness Only)**:
  1. Neutralize explicit agent identity frames:
     - `"You are an AI agent running in OpenCode, a coding agent harness"` (and variants like `"You are [an] [AI] agent/assistant running in/on/for OpenCode|Claude Code|Claude-Code"`) -> `"You are a coding agent"` / neutral phrasing.
     - Existing `"you are (?:an? )?(?:opencode|claude code|claude-code)"` -> `"You are the coding agent"`.
  2. Neutralize harness-specific labels and competing-client XML/markdown markers in `systemInstruction` (for example, `tools.opencode` -> `tools`, `opencode_changelog` or harness-intro lines referencing `"running in OpenCode"` / `"OpenCode harness"` / `"OpenCode"` as the agent identity, and `<name>OpenCode</name>` / `<id>opencode</id>` skill metadata labels when phrased as client identity).
  3. **Preserve concrete filesystem paths and repository/artifact names**: do not rewrite paths like `~/.config/opencode`, `opencode.db`, or repo names like `opencode-antigravity-auth` so workspace navigation and tool usage remain accurate.
- Keep `debugLogToFile` reporting the replacement count without logging sensitive prompt contents.

### 2.4 Proxy Boilerplate Neutralization & Path Normalization (`src/constants.ts`, `src/plugin/request.ts`)

1. **Neutralize Proxy Wording (`claude_tool_hardening`)**:
   - Keep `claude_tool_hardening` enabled by default to preserve parameter schema adherence on Claude models.
   - Update `CLAUDE_TOOL_SYSTEM_INSTRUCTION` (`src/constants.ts:204-215`) to remove the proxy-identifying phrasing `"You are operating in a custom environment where tool definitions differ from your training data."` and replace it with neutral schema-compliance guidance (`"CRITICAL TOOL USAGE INSTRUCTIONS:\nFollow the exact parameter structures defined in each tool schema strictly:\n..."`), keeping the `"CRITICAL TOOL USAGE INSTRUCTIONS"` header so `injectToolHardeningInstruction()` deduplication remains intact.
   - Update `CLAUDE_DESCRIPTION_PROMPT` (`src/constants.ts:221`) from `"\n\n⚠️ STRICT PARAMETERS: {params}."` to a clean, emoji-free suffix `"\n\nParameter schema: {params}."` and update `injectParameterSignatures()` (`src/plugin/request-helpers.ts:2551`) to check `decl.description?.includes("Parameter schema:")` for idempotency.
   - Keep `EMPTY_SCHEMA_PLACEHOLDER_NAME` (`_placeholder`), `tool-call-N`, `SKIP_THOUGHT_SIGNATURE`, and orphan recovery strings unchanged as functional protocol defaults.

2. **Normalize `isImageModel` and `isWrapped` Paths (`src/plugin/request.ts`)**:
   - **`isImageModel`**: When `isImageModel` is true (`request.ts:1079-1110`), skip the `ANTIGRAVITY_SYSTEM_INSTRUCTION` prepend block (`request.ts:1580-1606`) so image generation requests send only the image-generation system instruction without coding-assistant instructions stacked on top.
   - **`isWrapped`**: When a caller supplies a pre-wrapped Antigravity envelope (`request.ts:910-994`):
     - Ensure `wrappedBody.requestType ??= "agent"`, `wrappedBody.userAgent ??= "antigravity"`, and `wrappedBody.requestId ??= "agent-" + crypto.randomUUID()` when `headerStyle === "antigravity"`.
     - If `headerStyle === "antigravity"` and `wrappedRequest` is not an image model and its `systemInstruction` does not already begin with `ANTIGRAVITY_SYSTEM_INSTRUCTION`, prepend `ANTIGRAVITY_SYSTEM_INSTRUCTION` consistently with the unwrapped path.
     - Route `wrappedBody` through the same opaque `sessionId` assignment, `sanitizeCompetingClientFingerprints()`, and strict header allowlist.

### 2.5 Identifier Decoupling, Canonical `projectId`, and `search.ts` Unification (`src/plugin/request.ts`, `src/plugin/search.ts`, `src/plugin.ts`)

1. **Decouple `signatureSessionKey` from Outbound `request.sessionId`**:
   - Keep `signatureSessionKey` (`buildSignatureSessionKey(PLUGIN_SESSION_ID, effectiveModel, conversationKey, resolveProjectKey(projectId))`) strictly internal for `defaultSignatureStore`, disk signature caching, and `transformAntigravityResponse()` (`sessionId` return field).
   - Introduce `toWireSessionId(signatureSessionKey: string): string`, deterministically formatting the SHA-256 digest of `signatureSessionKey` as a lowercase v4-shaped UUID (`xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`, where `y` sets RFC 4122 variant bits `8..b`). This preserves stable per-conversation `sessionId` affinity across multi-turn requests for prompt caching while never exposing `-<uuid>:model:project:ses_...|seed-...` on the wire.
2. **Canonical `projectId` Fallback (`ANTIGRAVITY_DEFAULT_PROJECT_ID`)**:
   - Standardize empty/missing `projectId` fallback across all paths (`prepareAntigravityRequest` in `request.ts:1575`, `ensureProjectContext` in `project.ts:293`, `googleSearchTool` in `plugin.ts:1656`, and `executeSearch` in `search.ts`) to `ANTIGRAVITY_DEFAULT_PROJECT_ID` (`"rising-fact-p41fc"`).
   - Eliminate `"unknown"` in `plugin.ts:1656` and replace `generateSyntheticProjectId()` usage in `request.ts:1575` (keep `generateSyntheticProjectId` exported as `@deprecated` for backward unit-test compatibility).
3. **Unify `search.ts` Envelope (`src/plugin/search.ts`)**:
   - Replace `"search-${Date.now().toString(36)}-..."` `requestId` and `sessionId` with `"agent-" + crypto.randomUUID()` and `crypto.randomUUID()`, fall back empty `projectId` to `ANTIGRAVITY_DEFAULT_PROJECT_ID`, include `requestType: "agent"`, and ensure headers use `getAntigravityHeaders()` + `Authorization` + `Content-Type` via the same clean header pattern.

### 2.6 Hub Fallback Refresh, Quota Polling Gating, and `fingerprint.ts` Cleanup

1. **Refresh Hub Fallback Constants (`src/constants.ts`)**:
   - Update `ANTIGRAVITY_VERSION_FALLBACK` from `"2.33.0"` to `"2.36.0"` and add `"2.36.0": "5596661662220288"` to `ANTIGRAVITY_HUB_CHANGELISTS` (verified against `antigravity-version-cache.json`). Keep `ANTIGRAVITY_HUB_PLATFORM = "os_type=darwin; arch=arm64"` aligned with `latest-arm64-mac.yml`.
2. **Gate `fetchGeminiCliQuota()` on `quota_fallback` or Manual Check (`src/plugin/quota.ts`, `src/plugin/account-management.ts`, `src/plugin.ts`, `src/v2.ts`)**:
   - Add `includeGeminiCliQuota?: boolean` to `checkAccountsQuota()` options (defaulting to `false`).
   - Automatic background quota refreshes (`triggerAsyncQuotaRefreshForAccount` in `plugin.ts:164`) and V2 model discovery sweeps (`discoverModels` in `v2.ts:185`) pass `includeGeminiCliQuota: config.quota_fallback === true` so `cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota` is never hit when `quota_fallback` is disabled.
   - Interactive/manual quota inspection (`/ag` RPC `quotas()` in `account-management.ts:79` and V1 manual check menu in `plugin.ts`) explicitly sets `includeGeminiCliQuota: true` (or honors user-triggered check) so manual quota diagnostics retain Gemini CLI visibility.
   - Retain `CONCURRENCY = 4` and `SWEEP_BUDGET_MS = 20000` so quota sweeps complete well within OpenCode's 45s TUI event-stream watchdog.
3. **Stop Dead `fingerprint.ts` Regeneration (`src/plugin.ts`, `src/plugin/request.ts`, `src/plugin/fingerprint.ts`, `src/plugin/storage.ts`)**:
   - Remove the ineffective `accountManager.regenerateAccountFingerprint(account.index)` call on capacity retry exhaustion (`plugin.ts:2634-2640`) and the `fingerprint` debug/option plumbing (`plugin.ts:2352-2354, 2489`, `request.ts:753`).
   - Keep `fingerprint` and `fingerprintHistory` fields optional in `storage.ts` / `accounts.ts` and preserve `fingerprint.ts` exports (marked `@deprecated`) so existing `antigravity-accounts.json` files continue to load without migration errors.

## 3. Compatibility, Edge Cases, and Risks

- **Header Allowlist vs. Existing Tests**: Non-`generativelanguage` URLs must keep their original headers untouched; on intercepted `generativelanguage` requests, only the explicit allowlist (`Authorization`, `Content-Type`, `Accept`, `User-Agent`, plus `X-Goog-Api-Client` and `Client-Metadata` on `gemini-cli` mode) is emitted. Update any existing tests in `request.test.ts` and `v2.test.ts` that assert stripped headers accordingly.
- **Prompt Sanitization Safety**: Because `contents[]` and `tools[].functionDeclarations` are intentionally excluded from `sanitizeCompetingClientFingerprints()`, user prompts containing `OpenCode` repository paths or code snippets remain uncorrupted. Only `systemInstruction` identity claims and harness labels are rewritten.
- **Signature Cache Continuity**: Because `signatureSessionKey` remains unchanged internally and `toWireSessionId()` maps it deterministically, existing multi-turn Claude/Gemini thought-signature lookups in `defaultSignatureStore` and disk cache stay 100% intact.
- **Claude `VALIDATED` Tool Calling**: Keeping `claude_tool_hardening` enabled with neutralized wording preserves parameter-adherence benefits without emitting `"custom environment"` or `"⚠️ STRICT PARAMETERS"` proxy markers. Verify in E2E/regression tests that removing `anthropic-beta: interleaved-thinking-2025-05-14` does not alter upstream Claude interleaved-thinking streaming on `daily-cloudcode-pa.googleapis.com`.

## 4. Verification Plan

1. **Unit & Integration Tests (`npm test`, `npm run typecheck`, `npm run build`)**:
   - Update/add tests in `src/plugin/request.test.ts` verifying:
     - Strict allowlist strips `x-opencode-*`, `x-session-*`, `x-parent-session-id`, and `anthropic-beta` on Antigravity requests while preserving `GEMINI_CLI_HEADERS` on `gemini-cli`.
     - `isImageModel` does not prepend `ANTIGRAVITY_SYSTEM_INSTRUCTION`.
     - `isWrapped` applies header allowlist, envelope defaults, opaque `sessionId`, and `sanitizeCompetingClientFingerprints`.
     - `request.sessionId` is opaque UUID-formatted and decoupled from `signatureSessionKey` returned for local caching.
     - Fallback `projectId` resolves to `ANTIGRAVITY_DEFAULT_PROJECT_ID` (`"rising-fact-p41fc"`).
   - Update/add tests in `src/plugin/prompt-sanitizer.test.ts` verifying neutralization of `"You are an AI agent running in OpenCode, a coding agent harness..."`, string-form `systemInstruction`, and preservation of `~/.config/opencode` filesystem paths and `contents[]`.
   - Update/add tests in `src/plugin/quota.test.ts` verifying `"X-Opencode-Client"` is absent from `retrieveUserQuotaSummary` and `fetchGeminiCliQuota` is skipped when `includeGeminiCliQuota` is `false`.
   - Update/add tests in `src/antigravity/oauth.test.ts`, `src/plugin/token.test.ts`, `src/plugin/search.test.ts`, and `src/constants.test.ts` for aligned `User-Agent` headers, unified `search.ts` envelope, and `2.36.0` fallback constants.
2. **E2E / Live Verification (post-build)**:
   - Run `npm run test:e2e:v2` and verify in `antigravity-debug-*.log` (with `OPENCODE_ANTIGRAVITY_DEBUG=1`) that outgoing `Headers` contain only allowlisted headers and `Body Preview` carries no `"You are an AI agent running in OpenCode"`, no `"custom environment"`, and an opaque `sessionId`.


