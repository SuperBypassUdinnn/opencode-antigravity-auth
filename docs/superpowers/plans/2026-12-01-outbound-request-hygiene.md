# Outbound Request Hygiene and Protocol Consistency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate outbound third-party client leaks and protocol inconsistencies across HTTP headers, system instructions, request envelopes, OAuth/token requests, and quota polling in `opencode-antigravity-auth`.

**Architecture:** Enforce an explicit outbound HTTP header allowlist (`Authorization`, `Content-Type`, `Accept`, `User-Agent`, plus `GEMINI_CLI_HEADERS` when `headerStyle === "gemini-cli"`), decouple internal `signatureSessionKey` from an opaque deterministic UUID wire `sessionId`, neutralize OpenCode identity/harness strings in `systemInstruction` only, standardize `projectId` fallback and `search.ts` envelopes, and gate `cloudcode-pa` quota polling behind `quota_fallback` / manual inspection.

**Tech Stack:** TypeScript (`strict: true`, `verbatimModuleSyntax: true`, ESM `.ts` imports, no semicolons, 2-space indent, double quotes), Vitest, Zod v4, Node `node:crypto`.

**Spec:** `docs/superpowers/specs/2026-12-01-outbound-request-hygiene-design.md`

## Global Constraints

- Follow `AGENTS.MD` project conventions: 2-space indentation, double quotes, trailing commas, no semicolons, `import type` for type-only imports, `.ts` relative import extensions, named exports only, no `as any` / `@ts-ignore`.
- Preserve `ANTIGRAVITY_HUB_PLATFORM = "os_type=darwin; arch=arm64"` (`src/constants.ts`) and keep `constants.test.ts` invariants intact.
- `sanitizeCompetingClientFingerprints()` must ONLY mutate `systemInstruction` (`string` or `parts[].text`), never `contents[]` or `tools[].functionDeclarations[].description`, and must preserve filesystem paths (`~/.config/opencode`, `opencode.db`) and repository names.
- Keep `EMPTY_SCHEMA_PLACEHOLDER_NAME` (`_placeholder`), `tool-call-N`, and `SKIP_THOUGHT_SIGNATURE` functional defaults intact.
- Keep `fingerprint` and `fingerprintHistory` fields optional in storage schemas so existing `antigravity-accounts.json` files continue loading without migration errors.
- Do NOT commit changes to `main` or push without explicit user instruction (branch-before-commit in PR-flow repos; every implementation change requires `npm run typecheck`, `npm test`, `npm run build`, and `code-review`).

## Review Focus

- Mixed-case host/SDK headers (`X-Opencode-Client`, `X-Session-Affinity`, `Anthropic-Beta`) or non-`generativelanguage` URLs passed into `prepareAntigravityRequest` / `v2.ts` `scopedFetch`: `generativelanguage` requests must emit only allowlisted headers case-insensitively, while non-`generativelanguage` requests must keep original headers untouched.
- `isWrapped` payloads arriving with string `systemInstruction` or missing `systemInstruction` / `requestType` / `userAgent` / `requestId`: must normalize envelope defaults, prepend `ANTIGRAVITY_SYSTEM_INSTRUCTION` (if non-image and not already present), sanitize, and never throw.
- `systemInstruction` containing both `"You are an AI agent running in OpenCode, a coding agent harness..."` and legitimate paths like `~/.config/opencode/opencode.jsonc`, alongside a `contents[]` message mentioning `"You are opencode"`: must neutralize only the `systemInstruction` identity/harness strings while keeping paths and `contents[]` byte-identical.
- Tool descriptions naturally containing `"Parameters:"` passed to `injectParameterSignatures()`: idempotency guard checking `"Parameter schema:"` must still append once and skip on a second call.
- `checkAccountsQuota()` called with default options vs `{ includeGeminiCliQuota: true }`: default sweep must make zero requests to `cloudcode-pa.googleapis.com`, whereas explicit manual checks (`includeGeminiCliQuota: true`) still query `retrieveUserQuota`.

## File Structure

- `src/constants.ts`: Refresh `ANTIGRAVITY_VERSION_FALLBACK` / `ANTIGRAVITY_HUB_CHANGELISTS` to `2.36.0`; neutralize `CLAUDE_TOOL_SYSTEM_INSTRUCTION` and `CLAUDE_DESCRIPTION_PROMPT`.
- `src/plugin/request-helpers.ts`: Update `injectParameterSignatures()` default template and idempotency marker to `Parameter schema:`.
- `src/antigravity/oauth.ts` & `src/plugin/token.ts`: Align `User-Agent` to `ANTIGRAVITY_NODE_API_CLIENT` on `oauth2.googleapis.com` and `oauth2/v1/userinfo`.
- `src/plugin/request.ts`: Implement `buildCleanOutboundHeaders()`, `toWireSessionId()`, expanded `sanitizeCompetingClientFingerprints()`, `isImageModel` / `isWrapped` normalization, canonical `ANTIGRAVITY_DEFAULT_PROJECT_ID` fallback, and drop `PrepareRequestOptions.fingerprint` header coupling.
- `src/v2.ts`: Ensure `Request`-typed inputs in `scopedFetch` / `transport.fetch` preserve cleaned headers and pass `includeGeminiCliQuota: config.quota_fallback === true` in `discoverModels()`.
- `src/plugin/search.ts` & `src/plugin.ts` (`googleSearchTool`): Unify `search.ts` envelope (`requestType`, `agent-<uuid>`, UUID `sessionId`, `ANTIGRAVITY_DEFAULT_PROJECT_ID` fallback).
- `src/plugin/quota.ts`, `src/plugin/account-management.ts`, `src/plugin.ts`, `src/plugin/fingerprint.ts`: Remove `"X-Opencode-Client": "cli"`, gate `fetchGeminiCliQuota()` on `includeGeminiCliQuota`, stop `regenerateAccountFingerprint()` calls in retry loop, and mark `fingerprint.ts` helpers `@deprecated`.
- Colocated test suites: `src/constants.test.ts`, `src/plugin/request-helpers.test.ts`, `src/antigravity/oauth.test.ts`, `src/plugin/token.test.ts`, `src/plugin/prompt-sanitizer.test.ts`, `src/plugin/request.test.ts`, `src/v2.test.ts`, `src/plugin/search.test.ts`, `src/plugin/quota.test.ts`, `src/plugin/account-management.test.ts`.

---

### Task 1: Hub Fallback Constants & Neutralized Tool Hardening Copy

**Files:**
- Modify: `src/constants.ts:73-86,204-222`
- Modify: `src/plugin/request-helpers.ts:2536-2555`
- Test: `src/constants.test.ts`
- Test: `src/plugin/request-helpers.test.ts:1280-1450`

**Interfaces:**
- Produces:
  - `ANTIGRAVITY_VERSION_FALLBACK = "2.36.0"` and `ANTIGRAVITY_HUB_CHANGELISTS["2.36.0"] = "5596661662220288"` in `src/constants.ts`
  - `CLAUDE_TOOL_SYSTEM_INSTRUCTION` (keeps `"CRITICAL TOOL USAGE INSTRUCTIONS:"` prefix, drops `"custom environment"`)
  - `CLAUDE_DESCRIPTION_PROMPT = "\n\nParameter schema: {params}."`
  - `injectParameterSignatures(tools: any[], promptTemplate?: string): any[]` in `src/plugin/request-helpers.ts` using `"\n\nParameter schema: {params}."` default and checking `"Parameter schema:"`

- [ ] **Step 1: Write failing tests in `src/constants.test.ts` and `src/plugin/request-helpers.test.ts`**

Add assertions to `src/constants.test.ts`:
```ts
it("uses 2.36.0 fallback version with its verified changelist", () => {
  expect(ANTIGRAVITY_VERSION_FALLBACK).toBe("2.36.0")
  expect(ANTIGRAVITY_HUB_CHANGELISTS["2.36.0"]).toBe("5596661662220288")
  expect(getAntigravityUserAgent("2.36.0")).toBe(
    "antigravity/hub/2.36.0 (aidev_client; os_type=darwin; arch=arm64; cl=5596661662220288)",
  )
})

it("avoids proxy boilerplate phrases in Claude tool hardening constants", () => {
  expect(CLAUDE_TOOL_SYSTEM_INSTRUCTION).not.toMatch(/custom environment/i)
  expect(CLAUDE_TOOL_SYSTEM_INSTRUCTION).toContain("CRITICAL TOOL USAGE INSTRUCTIONS:")
  expect(CLAUDE_DESCRIPTION_PROMPT).toBe("\n\nParameter schema: {params}.")
  expect(CLAUDE_DESCRIPTION_PROMPT).not.toContain("⚠️")
})
```

Update assertions in `src/plugin/request-helpers.test.ts` (lines 1290-1445) to expect `"Parameter schema:"` instead of `"STRICT PARAMETERS:"`, and add a Review Focus test ensuring a description containing `"Parameters: see docs"` is NOT falsely skipped by `"Parameter schema:"` idempotency and is skipped on the second pass:
```ts
it("appends Parameter schema even when description mentions Parameters:, and skips duplicate", () => {
  const tools = [{
    functionDeclarations: [{
      name: "read",
      description: "Parameters: path to read",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    }],
  }]
  const once = injectParameterSignatures(tools)
  expect(once[0].functionDeclarations[0].description).toContain("\n\nParameter schema:")
  const twice = injectParameterSignatures(once)
  expect(twice[0].functionDeclarations[0].description).toBe(once[0].functionDeclarations[0].description)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/constants.test.ts src/plugin/request-helpers.test.ts`
Expected: FAIL on fallback version (`2.33.0` != `2.36.0`), `"custom environment"`, and `"Parameter schema:"`.

- [ ] **Step 3: Update `src/constants.ts` and `src/plugin/request-helpers.ts`**

- In `src/constants.ts`:
  - Set `ANTIGRAVITY_VERSION_FALLBACK = "2.36.0"` and add `"2.36.0": "5596661662220288"` to `ANTIGRAVITY_HUB_CHANGELISTS`.
  - Rewrite `CLAUDE_TOOL_SYSTEM_INSTRUCTION` keeping `"CRITICAL TOOL USAGE INSTRUCTIONS:"` and rules 1-6, replacing line 205 (`"You are operating in a custom environment where tool definitions differ from your training data."`) with `"Follow the exact tool schema definitions provided in this request:"` and updating rule 5 (`"When you see \"Parameter schema:\" in a tool description, treat those parameter types as authoritative"`).
  - Set `CLAUDE_DESCRIPTION_PROMPT = "\n\nParameter schema: {params}."`.
- In `src/plugin/request-helpers.ts`:
  - Update `injectParameterSignatures` default `promptTemplate = "\n\nParameter schema: {params}."` and check `decl.description?.includes("Parameter schema:")`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/constants.test.ts src/plugin/request-helpers.test.ts`
Expected: PASS

---

### Task 2: OAuth & Token Refresh `User-Agent` Alignment

**Files:**
- Modify: `src/antigravity/oauth.ts:4-13,232-265`
- Modify: `src/plugin/token.ts:1-2,149-162`
- Test: `src/antigravity/oauth.test.ts`
- Test: `src/plugin/token.test.ts`

**Interfaces:**
- Consumes: `ANTIGRAVITY_NODE_API_CLIENT` from `src/constants.ts`
- Produces: Consistent `"User-Agent": ANTIGRAVITY_NODE_API_CLIENT` on `https://oauth2.googleapis.com/token` (`oauth.ts`, `token.ts`) and `https://www.googleapis.com/oauth2/v1/userinfo` (`oauth.ts`)

- [ ] **Step 1: Write failing tests in `src/antigravity/oauth.test.ts` and `src/plugin/token.test.ts`**

In `src/antigravity/oauth.test.ts`:
```ts
it("sends ANTIGRAVITY_NODE_API_CLIENT User-Agent on token exchange and userinfo", async () => {
  // mock fetch for token, userinfo, and loadCodeAssist
  // assert token call headers["User-Agent"] === ANTIGRAVITY_NODE_API_CLIENT
  // assert userinfo call headers["User-Agent"] === ANTIGRAVITY_NODE_API_CLIENT
})
```

In `src/plugin/token.test.ts`:
```ts
it("sends ANTIGRAVITY_NODE_API_CLIENT User-Agent on refresh token requests", async () => {
  // assert fetchMock.mock.calls[0][1].headers["User-Agent"] === ANTIGRAVITY_NODE_API_CLIENT
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/antigravity/oauth.test.ts src/plugin/token.test.ts`
Expected: FAIL (`google-api-nodejs-client/9.15.1` in `oauth.ts`, `undefined` in `token.ts`).

- [ ] **Step 3: Update `src/antigravity/oauth.ts` and `src/plugin/token.ts`**

- In `src/antigravity/oauth.ts`: import `ANTIGRAVITY_NODE_API_CLIENT` from `../constants` and set `"User-Agent": ANTIGRAVITY_NODE_API_CLIENT` on both `tokenResponse` (`line 238`) and `userInfoResponse` (`line 262`).
- In `src/plugin/token.ts`: import `ANTIGRAVITY_NODE_API_CLIENT` from `../constants` and add `"User-Agent": ANTIGRAVITY_NODE_API_CLIENT` to the `headers` object in `requestAccessToken()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/antigravity/oauth.test.ts src/plugin/token.test.ts`
Expected: PASS

### Task 3: System Instruction Competing-Client Sanitizer Expansion

**Files:**
- Modify: `src/plugin/request.ts:768-808`
- Test: `src/plugin/prompt-sanitizer.test.ts`

**Interfaces:**
- Produces:
  - `sanitizeCompetingClientFingerprints(bodyText: string): { body: string; replacements: number }` in `src/plugin/request.ts` supporting both `string` and `{ parts: Array<{ text?: unknown }> }` `systemInstruction` at top-level and under `payload.request`, neutralizing identity claims and harness labels while leaving filesystem paths, repository names, `contents[]`, and `tools[]` untouched.

- [ ] **Step 1: Write failing tests in `src/plugin/prompt-sanitizer.test.ts`**

Add tests covering:
```ts
it("neutralizes 'You are an AI agent running in OpenCode' harness intro", () => {
  const input = envelope("You are an AI agent running in OpenCode, a coding agent harness. Help the user.");
  const { body, replacements } = sanitizeCompetingClientFingerprints(input);
  expect(replacements).toBeGreaterThanOrEqual(1);
  expect(systemOf(body)).not.toMatch(/running in opencode|coding agent harness/i);
  expect(systemOf(body)).toContain("You are a coding agent");
});

it("neutralizes OpenCode identity labels while preserving filesystem paths and repo names", () => {
  const input = envelope(
    "You are an AI agent running in OpenCode.\n" +
    "<id>opencode</id><name>OpenCode</name>\n" +
    "Read ~/.config/opencode/opencode.jsonc and opencode-antigravity-auth.",
  );
  const { body } = sanitizeCompetingClientFingerprints(input);
  const text = systemOf(body);
  expect(text).not.toContain("<name>OpenCode</name>");
  expect(text).toContain("~/.config/opencode/opencode.jsonc");
  expect(text).toContain("opencode-antigravity-auth");
});

it("sanitizes string-typed systemInstruction and leaves contents[] and tools[] byte-identical", () => {
  const input = JSON.stringify({
    systemInstruction: "You are an AI agent running in OpenCode. Use tools.opencode.read.",
    contents: [{ role: "user", parts: [{ text: "You are opencode and tools.opencode.read" }] }],
    tools: [{ functionDeclarations: [{ name: "opencode_changelog", description: "Read OpenCode changelog" }] }],
  });
  const { body, replacements } = sanitizeCompetingClientFingerprints(input);
  const parsed = JSON.parse(body);
  expect(replacements).toBeGreaterThanOrEqual(2);
  expect(parsed.systemInstruction).not.toMatch(/running in opencode|tools\.opencode/i);
  expect(parsed.contents[0].parts[0].text).toBe("You are opencode and tools.opencode.read");
  expect(parsed.tools[0].functionDeclarations[0].description).toBe("Read OpenCode changelog");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/prompt-sanitizer.test.ts`
Expected: FAIL on `"running in OpenCode"`, `<name>OpenCode</name>`, and string-typed `systemInstruction`.

- [ ] **Step 3: Expand `COMPETING_CLIENT_PATTERNS` and `sanitizeCompetingClientFingerprints` in `src/plugin/request.ts`**

- Expand `COMPETING_CLIENT_PATTERNS` (apply before or in specificity order) to neutralize:
  - `/tools\.(?:opencode|claude[-_]?code)\b/gi` -> `"tools"`
  - `/you are (?:an? )?(?:ai )?(?:coding )?(?:agent|assistant) running in (?:opencode|claude code|claude-code)(?:,\s*a coding agent harness)?/gi` -> `"You are a coding agent"`
  - `/you are (?:an? )?(?:opencode|claude code|claude-code)\b/gi` -> `"You are the coding agent"`
  - `/<(id|name)>(?:opencode|claude[-_]?code)<\/\1>/gi` -> `<$1>coding-agent</$1>`
  - `/\b(?:opencode|claude[- ]?code)\s+(?:harness|agent harness)\b/gi` -> `"coding harness"`
- Update `visit(payload)` inside `sanitizeCompetingClientFingerprints()` to handle both `typeof container.systemInstruction === "string"` and `Array.isArray(container.systemInstruction?.parts)` without touching `contents` or `tools`.
- Ensure regexes never strip `/opencode` path segments (`~/.config/opencode`) or hyphenated repo/package names (`opencode-antigravity-auth`, `opencode.db`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/prompt-sanitizer.test.ts`
Expected: PASS

---

### Task 4: Strict Outbound Header Allowlist, Envelope Normalization, & Wire `sessionId` Decoupling

**Files:**
- Modify: `src/plugin/request.ts:720-755,809-996,1079-1115,1570-1695`
- Modify: `src/v2.ts:146-155`
- Test: `src/plugin/request.test.ts`
- Test: `src/v2.test.ts`

**Interfaces:**
- Consumes: `ANTIGRAVITY_DEFAULT_PROJECT_ID`, `GEMINI_CLI_HEADERS`, `getAntigravityUserAgent`, `ANTIGRAVITY_SYSTEM_INSTRUCTION` from `src/constants.ts`; `sanitizeCompetingClientFingerprints` from Task 3
- Produces:
  - `toWireSessionId(signatureSessionKey: string): string` in `src/plugin/request.ts` (SHA-256 -> lowercase RFC 4122 v4-shaped UUID `8-4-4-4-12`)
  - `buildCleanOutboundHeaders(initHeaders: HeadersInit | undefined, accessToken: string, headerStyle: HeaderStyle, streaming: boolean, hasBody: boolean): Headers` in `src/plugin/request.ts`
  - Updated `prepareAntigravityRequest()` (no `PrepareRequestOptions.fingerprint` header side-effects; clean headers; `ANTIGRAVITY_DEFAULT_PROJECT_ID` fallback; `isImageModel` skips `ANTIGRAVITY_SYSTEM_INSTRUCTION`; `isWrapped` normalizes envelope, `systemInstruction`, opaque `sessionId`, and headers)

- [ ] **Step 1: Write failing tests in `src/plugin/request.test.ts` and `src/v2.test.ts`**

Add tests in `src/plugin/request.test.ts`:
```ts
it("strips x-opencode-*, x-session-*, x-parent-session-id, and anthropic-beta via strict allowlist on antigravity requests", () => {
  const result = prepareAntigravityRequest(
    "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-5-5-high:streamGenerateContent",
    {
      method: "POST",
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      headers: {
        "x-opencode-client": "cli",
        "X-Opencode-Session-Id": "ses_abc",
        "x-opencode-project": "proj123",
        "X-Session-Affinity": "ses_abc",
        "X-Session-Id": "ses_abc",
        "x-parent-session-id": "ses_parent",
        "Anthropic-Beta": "interleaved-thinking-2025-05-14",
        "x-goog-api-key": "sentinel",
        "x-custom-host": "leak",
      },
    },
    mockAccessToken,
    mockProjectId,
    undefined,
    "antigravity",
  );
  const headers = result.init.headers as Headers;
  expect(headers.get("Authorization")).toBe(`Bearer ${mockAccessToken}`);
  expect(headers.get("User-Agent")).toBe(getAntigravityUserAgent());
  expect(headers.get("Accept")).toBe("text/event-stream");
  expect(headers.get("Content-Type")).toBe("application/json");
  for (const forbidden of [
    "x-opencode-client", "x-opencode-session-id", "x-opencode-project",
    "x-session-affinity", "x-session-id", "x-parent-session-id",
    "anthropic-beta", "x-goog-api-key", "x-custom-host",
  ]) {
    expect(headers.get(forbidden)).toBeNull();
  }
});

it("emits an opaque UUID wire sessionId distinct from internal signatureSessionKey, and uses ANTIGRAVITY_DEFAULT_PROJECT_ID fallback", () => {
  const result = prepareAntigravityRequest(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-high:generateContent",
    { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }], sessionId: "ses_123" }) },
    mockAccessToken,
    "",
  );
  const body = JSON.parse(result.init.body as string);
  expect(body.project).toBe("rising-fact-p41fc");
  expect(body.request.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(body.request.sessionId).not.toContain("ses_123");
  expect(result.sessionId).toContain("ses_123");
});

it("does not prepend ANTIGRAVITY_SYSTEM_INSTRUCTION on image generation models", () => {
  const result = prepareAntigravityRequest(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent",
    { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "cat" }] }] }) },
    mockAccessToken,
    mockProjectId,
  );
  const body = JSON.parse(result.init.body as string);
  expect(body.request.systemInstruction.parts[0].text).toMatch(/^You are an AI image generator/);
  expect(body.request.systemInstruction.parts[0].text).not.toContain("You are Antigravity");
});

it("normalizes pre-wrapped (isWrapped) requests with allowlisted headers, defaults, string systemInstruction, and sanitizer", () => {
  const result = prepareAntigravityRequest(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-high:streamGenerateContent",
    {
      method: "POST",
      headers: { "x-opencode-client": "cli", "anthropic-beta": "x" },
      body: JSON.stringify({
        project: "",
        model: "gemini-4-hydrogen-high",
        request: {
          systemInstruction: "You are an AI agent running in OpenCode.",
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
        },
      }),
    },
    mockAccessToken,
    "",
  );
  const headers = result.init.headers as Headers;
  expect(headers.get("x-opencode-client")).toBeNull();
  expect(headers.get("anthropic-beta")).toBeNull();
  const body = JSON.parse(result.init.body as string);
  expect(body.project).toBe("rising-fact-p41fc");
  expect(body.requestType).toBe("agent");
  expect(body.userAgent).toBe("antigravity");
  expect(body.requestId).toMatch(/^agent-/);
  expect(body.request.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(body.request.systemInstruction.parts[0].text).toContain("You are Antigravity");
  expect(body.request.systemInstruction.parts[0].text).not.toMatch(/running in OpenCode/i);
});
```
Also verify in `src/v2.test.ts` that `scopedFetch` + `transport.fetch` strips `x-opencode-client` and `x-session-id` when passed via `Request` or `init.headers`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/request.test.ts src/v2.test.ts`
Expected: FAIL on leaked headers, `sessionId`, `project`, `isImageModel` prompt, and `isWrapped` normalization.

- [ ] **Step 3: Implement `buildCleanOutboundHeaders`, `toWireSessionId`, and envelope normalization in `src/plugin/request.ts` & `src/v2.ts`**

- In `src/plugin/request.ts`:
  - Import `ANTIGRAVITY_DEFAULT_PROJECT_ID` from `../constants`.
  - Implement `toWireSessionId(signatureSessionKey: string): string` using SHA-256 digest formatted as lowercase UUID v4-shaped string (`8-4-4-4-12` with version nibble `4` and variant bits `8..b`).
  - Implement `buildCleanOutboundHeaders(initHeaders, accessToken, headerStyle, streaming, hasBody)`: builds a fresh `Headers` instance keeping only `Authorization`, `Content-Type` (if provided in `initHeaders` or `hasBody` -> `"application/json"`), `Accept` (`"text/event-stream"` when `streaming`, else preserved if present), and `User-Agent` (for `antigravity`), or `GEMINI_CLI_HEADERS` (for `gemini-cli`). Also strip `x-opencode-*`, `x-session-*`, `x-parent-session-id`, `x-api-key`, `x-goog-api-key`, `x-goog-user-project` on non-model-action `generativelanguage` URLs (line 864), while leaving non-`generativelanguage` URLs untouched (line 844).
  - Remove the `anthropic-beta` injection block (`lines 1648-1659`).
  - Remove `fingerprint` from `PrepareRequestOptions` (or mark `@deprecated` without using it).
  - In `isImageModel` path, guard line 1580 with `if (headerStyle === "antigravity" && !isImageModel)` so image generation prompts do not receive `ANTIGRAVITY_SYSTEM_INSTRUCTION`.
  - Use `ANTIGRAVITY_DEFAULT_PROJECT_ID` as fallback when `projectId?.trim()` is empty on both `isWrapped` and unwrapped paths (`resolvedProjectId`).
  - On `isWrapped` path: set `wrappedBody.project = wrappedBody.project?.trim() || resolvedProjectId || ANTIGRAVITY_DEFAULT_PROJECT_ID`; when `headerStyle === "antigravity"`, set `wrappedBody.requestType ??= "agent"`, `wrappedBody.userAgent ??= "antigravity"`, `wrappedBody.requestId ??= "agent-" + crypto.randomUUID()`, prepend `ANTIGRAVITY_SYSTEM_INSTRUCTION` on non-image `request` if not already prefixed (converting string `systemInstruction` to `{ role: "user", parts: [...] }`), and assign `(req as Record<string, unknown>).sessionId = toWireSessionId(signatureSessionKey)` while returning `sessionId = signatureSessionKey`.
  - On unwrapped path: assign `(wrappedBody.request as Record<string, unknown>).sessionId = toWireSessionId(signatureSessionKey)` while keeping `sessionId = signatureSessionKey` on the return object for `transformAntigravityResponse()`.
- In `src/v2.ts:146-154`: ensure `transport.fetch` preserves the cleaned `Headers` object cleanly (and strips `x-goog-api-key` as defense-in-depth).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/request.test.ts src/v2.test.ts`
Expected: PASS (update any existing `request.test.ts` expectations that previously asserted `generateSyntheticProjectId()` random pattern or `anthropic-beta` header if present).

### Task 5: Unified `search.ts` Envelope & Canonical `projectId` Fallback

**Files:**
- Modify: `src/plugin/search.ts:1-16,100-112,223-295`
- Modify: `src/plugin.ts:1655-1657` (`googleSearchTool`)
- Test: `src/plugin/search.test.ts`

**Interfaces:**
- Consumes: `ANTIGRAVITY_DEFAULT_PROJECT_ID`, `ANTIGRAVITY_ENDPOINT`, `getAntigravityHeaders` from `src/constants.ts`
- Produces: `executeSearch()` sending `requestType: "agent"`, `requestId: "agent-<uuid>"`, UUID `sessionId`, and canonical `ANTIGRAVITY_DEFAULT_PROJECT_ID` fallback when `projectId` is missing/`"unknown"`.

- [ ] **Step 1: Write failing tests in `src/plugin/search.test.ts`**

Add assertions to `src/plugin/search.test.ts`:
```ts
it("sends unified agent envelope and canonical projectId fallback", async () => {
  const fetchMock = mockFetch(makeResponse("ok"));
  vi.stubGlobal("fetch", fetchMock);
  await executeSearch({ query: "test" }, "tok", "");
  const [, init] = fetchMock.mock.calls[0]!;
  const body = JSON.parse(String(init?.body));
  expect(body.project).toBe("rising-fact-p41fc");
  expect(body.requestType).toBe("agent");
  expect(body.userAgent).toBe("antigravity");
  expect(body.requestId).toMatch(/^agent-[0-9a-f-]{36}$/);
  expect(body.request.sessionId).toMatch(/^[0-9a-f-]{36}$/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/plugin/search.test.ts`
Expected: FAIL (`body.project === ""`, `requestType === undefined`, `requestId` starts with `"search-"`).

- [ ] **Step 3: Update `src/plugin/search.ts` and `src/plugin.ts:1656`**

- In `src/plugin/search.ts`:
  - Import `crypto` (`randomUUID`) from `"node:crypto"` and `ANTIGRAVITY_DEFAULT_PROJECT_ID` from `"../constants"`.
  - Replace `generateRequestId()` / `getSessionId()` `"search-..."` generation with `agent-${randomUUID()}` and `randomUUID()`.
  - Normalize `effectiveProjectId = projectId?.trim() && projectId.trim() !== "unknown" ? projectId.trim() : ANTIGRAVITY_DEFAULT_PROJECT_ID`.
  - Add `requestType: "agent"` to `wrappedBody`.
- In `src/plugin.ts:1656` (`googleSearchTool`): change fallback from `"unknown"` to `ANTIGRAVITY_DEFAULT_PROJECT_ID`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/plugin/search.test.ts`
Expected: PASS

---

### Task 6: Quota Polling Gating, `X-Opencode-Client` Removal, & Dead `fingerprint.ts` Cleanup

**Files:**
- Modify: `src/plugin/quota.ts:306-335,419-555`
- Modify: `src/plugin/account-management.ts:74-80`
- Modify: `src/plugin.ts:164,2352-2354,2489,2633-2641,3408`
- Modify: `src/v2.ts:185-188`
- Modify: `src/plugin/fingerprint.ts:130-170`
- Test: `src/plugin/quota.test.ts`
- Test: `src/plugin/account-management.test.ts`
- Test: `src/v2.test.ts`

**Interfaces:**
- Consumes: `ANTIGRAVITY_DEFAULT_PROJECT_ID` (`constants.ts`), `loadConfig` (`config/index.ts`)
- Produces:
  - `checkAccountsQuota(accounts, client, providerId?, options?: { includeDisabled?: boolean; includeGeminiCliQuota?: boolean; onAccountUpdated?: ...; signal?: AbortSignal; concurrency?: number })` in `src/plugin/quota.ts`
  - Clean `fetchUserQuotaSummary()` without `"X-Opencode-Client": "cli"`
  - Gated callers: `v2.ts` `discoverModels` and `plugin.ts` `triggerAsyncQuotaRefreshForAccount` pass `includeGeminiCliQuota: config.quota_fallback === true`; manual quota RPC in `account-management.ts` and CLI check in `plugin.ts` pass `includeGeminiCliQuota: true`

- [ ] **Step 1: Write failing tests in `src/plugin/quota.test.ts` and `src/plugin/account-management.test.ts`**

In `src/plugin/quota.test.ts`:
```ts
it("never sends X-Opencode-Client header on retrieveUserQuotaSummary", async () => {
  // mock fetch and assert headers.get("X-Opencode-Client") === null
});

it("skips cloudcode-pa retrieveUserQuota by default when includeGeminiCliQuota is omitted or false", async () => {
  // mock fetch, call checkAccountsQuota([account], client)
  // assert zero calls end with "/v1internal:retrieveUserQuota"
});
```
Update the two existing tests in `src/plugin/quota.test.ts` that expect `retrieveUserQuota` (`lines 56-98` and `150-165`) to pass `{ includeGeminiCliQuota: true }` explicitly.
In `src/plugin/account-management.test.ts`, assert `quotas` RPC calls `checkAccountsQuota` with `includeGeminiCliQuota: true`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/quota.test.ts src/plugin/account-management.test.ts`
Expected: FAIL (`X-Opencode-Client` present, `retrieveUserQuota` called unconditionally).

- [ ] **Step 3: Update `quota.ts`, `account-management.ts`, `v2.ts`, `plugin.ts`, and `fingerprint.ts`**

- In `src/plugin/quota.ts`:
  - Delete `"X-Opencode-Client": "cli"` from `fetchUserQuotaSummary()` (`line 321`).
  - Add `includeGeminiCliQuota?: boolean` to `checkAccountsQuota()` options (`default: false`).
  - Only invoke `fetchGeminiCliQuota(...)` when `options.includeGeminiCliQuota === true`; otherwise resolve `{ buckets: [] }` immediately without hitting `cloudcode-pa.googleapis.com`.
- In `src/plugin/account-management.ts:79` and `src/plugin.ts:3408`: pass `includeGeminiCliQuota: true` for manual `/ag` and CLI quota checks.
- In `src/plugin.ts:131,164,2958` (`triggerAsyncQuotaRefreshForAccount`) and `src/v2.ts:185` (`discoverModels`): add `includeGeminiCliQuota = false` parameter to `triggerAsyncQuotaRefreshForAccount`, pass `config.quota_fallback === true` at `plugin.ts:2964`, and pass `includeGeminiCliQuota: loadConfig(ctx.location.directory).quota_fallback === true` at `v2.ts:185`.
- In `src/plugin.ts`: remove `regenerateAccountFingerprint()` call on capacity exhaustion (`lines 2634-2640`), remove `fingerprint` debug log (`lines 2352-2354`), and remove `fingerprint: account.fingerprint` option (`line 2489`).
- In `src/plugin/fingerprint.ts`: mark `buildFingerprintHeaders` and fingerprint rotation helpers `@deprecated` while leaving exports and `storage.ts` / `accounts.ts` optional schemas intact for backward compatibility.

- [ ] **Step 4: Run full test suite, typecheck, and build**

Run: `npm run typecheck && npm test && npm run build`
Expected: `tsc --noEmit` exits 0, all Vitest files pass, `npm run build` compiles `dist/` cleanly.

- [ ] **Step 5: Run CodeGraph sync & strict code review before any commit**

Run `codegraph sync` in the repository, then execute the `code-review` skill (Standards + Spec axes against `main`) before creating a feature branch and committing (only if/when the user instructs committing).


