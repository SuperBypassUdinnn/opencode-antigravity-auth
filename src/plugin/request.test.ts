import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  prepareAntigravityRequest,
  transformAntigravityResponse,
  getPluginSessionId,
  isGenerativeLanguageRequest,
  __testExports,
} from "./request";
import { registerCatalogThinkingModelIds } from "./transform";
import { DEFAULT_CONFIG } from "./config";
import { debugLogToFile, initializeDebug } from "./debug";
import * as debugModule from "./debug";

vi.mock("./debug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./debug")>()),
  debugLogToFile: vi.fn(),
}));
import { SKIP_THOUGHT_SIGNATURE, getAntigravityUserAgent } from "../constants";
import * as config from "./config";
import { getCachedSignature } from "./cache";
import { probeStreamingResponseForEmpty } from "./core/streaming";
import type { SignatureStore, ThoughtBuffer, StreamingCallbacks, StreamingOptions } from "./core/streaming/types";

const {
  buildSignatureSessionKey,
  hashConversationSeed,
  extractTextFromContent,
  extractConversationSeedFromMessages,
  extractConversationSeedFromContents,
  resolveProjectKey,
  isGeminiToolUsePart,
  isGeminiThinkingPart,
  ensureThoughtSignature,
  hasSignedThinkingPart,
  hasToolUseInContents,
  hasSignedThinkingInContents,
  hasToolUseInMessages,
  hasSignedThinkingInMessages,
  generateSyntheticProjectId,
  MIN_SIGNATURE_LENGTH,
  transformStreamingPayload,
  createStreamingTransformer,
  transformSseLine,
  wrapBodyWithAbortLogging,
} = __testExports;

function createMockSignatureStore(): SignatureStore {
  const store = new Map<string, { text: string; signature: string }>();
  return {
    get: (key: string) => store.get(key),
    set: (key: string, value: { text: string; signature: string }) => store.set(key, value),
    has: (key: string) => store.has(key),
    delete: (key: string) => store.delete(key),
  };
}

function createMockThoughtBuffer(): ThoughtBuffer {
  const buffer = new Map<number, string>();
  return {
    get: (idx: number) => buffer.get(idx),
    set: (idx: number, text: string) => buffer.set(idx, text),
    clear: () => buffer.clear(),
  };
}

const defaultCallbacks: StreamingCallbacks = {};
const defaultOptions: StreamingOptions = {};
const defaultDebugState = { injected: false };

function withKeepThinking<T>(enabled: boolean, fn: () => T): T {
  const keepThinkingSpy = vi.spyOn(config, "getKeepThinking").mockReturnValue(enabled);
  try {
    return fn();
  } finally {
    keepThinkingSpy.mockRestore();
  }
}

describe("request.ts", () => {
  describe("getPluginSessionId", () => {
    it("returns consistent session ID across calls", () => {
      const id1 = getPluginSessionId();
      const id2 = getPluginSessionId();
      expect(id1).toBe(id2);
      expect(id1).toBeTruthy();
    });
  });

  describe("isGenerativeLanguageRequest", () => {
    it("returns true for generativelanguage.googleapis.com URLs", () => {
      expect(isGenerativeLanguageRequest("https://generativelanguage.googleapis.com/v1/models")).toBe(true);
    });

    it("returns false for other URLs", () => {
      expect(isGenerativeLanguageRequest("https://api.anthropic.com/v1/messages")).toBe(false);
    });

    it("returns false for non-string inputs", () => {
      expect(isGenerativeLanguageRequest({} as any)).toBe(false);
      expect(isGenerativeLanguageRequest(new Request("https://example.com"))).toBe(false);
    });
  });

  describe("buildSignatureSessionKey", () => {
    it("builds key from sessionId, model, project, and conversation", () => {
      const key = buildSignatureSessionKey("session-1", "claude-3", "conv-456", "proj-123");
      expect(key).toBe("session-1:claude-3:proj-123:conv-456");
    });

    it("uses defaults for missing optional params", () => {
      expect(buildSignatureSessionKey("s1", undefined, undefined, undefined)).toBe("s1:unknown:default:default");
      expect(buildSignatureSessionKey("s1", "model", undefined, undefined)).toBe("s1:model:default:default");
    });

    it("handles empty strings as defaults", () => {
      expect(buildSignatureSessionKey("s1", "", "", "")).toBe("s1:unknown:default:default");
    });
  });

  describe("hashConversationSeed", () => {
    it("returns consistent hash for same input", () => {
      const hash1 = hashConversationSeed("test-seed");
      const hash2 = hashConversationSeed("test-seed");
      expect(hash1).toBe(hash2);
    });

    it("returns different hash for different inputs", () => {
      const hash1 = hashConversationSeed("seed-1");
      const hash2 = hashConversationSeed("seed-2");
      expect(hash1).not.toBe(hash2);
    });

    it("handles empty string", () => {
      const hash = hashConversationSeed("");
      expect(hash).toBeTruthy();
    });
  });

  describe("extractTextFromContent", () => {
    it("extracts text from string content", () => {
      expect(extractTextFromContent("hello world")).toBe("hello world");
    });

    it("extracts first text from content array with text blocks", () => {
      const content = [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
      ];
      expect(extractTextFromContent(content)).toBe("hello");
    });

    it("returns empty string for non-text blocks", () => {
      const content = [{ type: "image", source: {} }];
      expect(extractTextFromContent(content)).toBe("");
    });

    it("returns first text block only (not concatenated)", () => {
      const content = [
        { type: "text", text: "before" },
        { type: "image", source: {} },
        { type: "text", text: "after" },
      ];
      expect(extractTextFromContent(content)).toBe("before");
    });

    it("returns empty string for null/undefined", () => {
      expect(extractTextFromContent(null)).toBe("");
      expect(extractTextFromContent(undefined)).toBe("");
    });
  });

  describe("extractConversationSeedFromMessages", () => {
    it("extracts seed from first user message", () => {
      const messages = [
        { role: "user", content: "first message" },
        { role: "assistant", content: "response" },
      ];
      const seed = extractConversationSeedFromMessages(messages);
      expect(seed).toContain("first message");
    });

    it("returns empty string when no user messages", () => {
      const messages = [{ role: "assistant", content: "response" }];
      expect(extractConversationSeedFromMessages(messages)).toBe("");
    });

    it("handles empty messages array", () => {
      expect(extractConversationSeedFromMessages([])).toBe("");
    });
  });

  describe("extractConversationSeedFromContents", () => {
    it("extracts seed from first user content", () => {
      const contents = [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "hi" }] },
      ];
      const seed = extractConversationSeedFromContents(contents);
      expect(seed).toContain("hello");
    });

    it("returns empty string when no user content", () => {
      const contents = [{ role: "model", parts: [{ text: "hi" }] }];
      expect(extractConversationSeedFromContents(contents)).toBe("");
    });
  });

  describe("resolveProjectKey", () => {
    it("returns candidate if it is a string", () => {
      expect(resolveProjectKey("my-project")).toBe("my-project");
    });

    it("returns fallback if candidate is not a string", () => {
      expect(resolveProjectKey(null, "fallback")).toBe("fallback");
      expect(resolveProjectKey(undefined, "fallback")).toBe("fallback");
      expect(resolveProjectKey({}, "fallback")).toBe("fallback");
    });

    it("returns undefined if no valid candidate or fallback", () => {
      expect(resolveProjectKey(null)).toBeUndefined();
      expect(resolveProjectKey(undefined)).toBeUndefined();
    });
  });

  describe("isGeminiToolUsePart", () => {
    it("returns true for functionCall parts", () => {
      expect(isGeminiToolUsePart({ functionCall: { name: "test" } })).toBe(true);
    });

    it("returns false for non-functionCall parts", () => {
      expect(isGeminiToolUsePart({ text: "hello" })).toBe(false);
      expect(isGeminiToolUsePart({ thought: true })).toBe(false);
    });

    it("returns false for null/undefined", () => {
      expect(isGeminiToolUsePart(null)).toBe(false);
      expect(isGeminiToolUsePart(undefined)).toBe(false);
    });
  });

  describe("isGeminiThinkingPart", () => {
    it("returns true for thought:true parts", () => {
      expect(isGeminiThinkingPart({ thought: true, text: "thinking..." })).toBe(true);
    });

    it("returns false for thought:false parts", () => {
      expect(isGeminiThinkingPart({ thought: false, text: "not thinking" })).toBe(false);
    });

    it("returns false for parts without thought property", () => {
      expect(isGeminiThinkingPart({ text: "hello" })).toBe(false);
    });
  });

  describe("ensureThoughtSignature", () => {
    it("adds sentinel signature when no cached signature exists", () => {
      const part = { thought: true, text: "thinking..." };
      const result = ensureThoughtSignature(part, "no-cache-session");
      // Now uses sentinel fallback to prevent API rejection
      expect(result.thoughtSignature).toBe("skip_thought_signature_validator");
    });

    it("replaces untrusted thoughtSignature with sentinel", () => {
      const existingSignature = "a".repeat(MIN_SIGNATURE_LENGTH + 10);
      const part = { thought: true, text: "thinking...", thoughtSignature: existingSignature };
      const result = ensureThoughtSignature(part, "session-key");
      expect(result.thoughtSignature).toBe("skip_thought_signature_validator");
    });

    it("does not modify non-thinking parts", () => {
      const part = { text: "regular text" };
      const result = ensureThoughtSignature(part, "session-key");
      expect(result.thoughtSignature).toBeUndefined();
    });

    it("returns null/undefined inputs unchanged", () => {
      expect(ensureThoughtSignature(null, "key")).toBeNull();
      expect(ensureThoughtSignature(undefined, "key")).toBeUndefined();
    });

    it("returns non-object inputs unchanged", () => {
      expect(ensureThoughtSignature("string", "key")).toBe("string");
      expect(ensureThoughtSignature(123, "key")).toBe(123);
    });
  });

  describe("hasSignedThinkingPart", () => {
    it("returns true for part with valid thoughtSignature", () => {
      const part = { thought: true, thoughtSignature: "a".repeat(MIN_SIGNATURE_LENGTH) };
      expect(hasSignedThinkingPart(part)).toBe(true);
    });

    it("returns true for type:thinking with valid signature field", () => {
      const part = { type: "thinking", thinking: "...", signature: "a".repeat(MIN_SIGNATURE_LENGTH) };
      expect(hasSignedThinkingPart(part)).toBe(true);
    });

    it("returns true for type:reasoning with valid signature field", () => {
      const part = { type: "reasoning", signature: "a".repeat(MIN_SIGNATURE_LENGTH) };
      expect(hasSignedThinkingPart(part)).toBe(true);
    });

    it("returns false for part with short signature", () => {
      const part = { thought: true, thoughtSignature: "short" };
      expect(hasSignedThinkingPart(part)).toBe(false);
    });

    it("returns false for part without signature", () => {
      const part = { thought: true, text: "no signature" };
      expect(hasSignedThinkingPart(part)).toBe(false);
    });
  });

  describe("hasToolUseInContents", () => {
    it("returns true when contents have functionCall", () => {
      const contents = [
        { role: "model", parts: [{ functionCall: { name: "test" } }] },
      ];
      expect(hasToolUseInContents(contents)).toBe(true);
    });

    it("returns false when no functionCall present", () => {
      const contents = [
        { role: "model", parts: [{ text: "hello" }] },
      ];
      expect(hasToolUseInContents(contents)).toBe(false);
    });

    it("handles empty contents", () => {
      expect(hasToolUseInContents([])).toBe(false);
    });
  });

  describe("hasSignedThinkingInContents", () => {
    it("returns true when contents have signed thinking", () => {
      const contents = [
        {
          role: "model",
          parts: [{ thought: true, thoughtSignature: "a".repeat(MIN_SIGNATURE_LENGTH) }],
        },
      ];
      expect(hasSignedThinkingInContents(contents)).toBe(true);
    });

    it("returns false when no signed thinking present", () => {
      const contents = [
        { role: "model", parts: [{ thought: true, text: "unsigned" }] },
      ];
      expect(hasSignedThinkingInContents(contents)).toBe(false);
    });
  });

  describe("hasToolUseInMessages", () => {
    it("returns true when messages have tool_use blocks", () => {
      const messages = [
        { role: "assistant", content: [{ type: "tool_use", id: "123", name: "test" }] },
      ];
      expect(hasToolUseInMessages(messages)).toBe(true);
    });

    it("returns false when no tool_use blocks", () => {
      const messages = [
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
      ];
      expect(hasToolUseInMessages(messages)).toBe(false);
    });

    it("handles string content", () => {
      const messages = [{ role: "assistant", content: "just text" }];
      expect(hasToolUseInMessages(messages)).toBe(false);
    });
  });

  describe("hasSignedThinkingInMessages", () => {
    it("returns true when messages have signed thinking blocks", () => {
      const messages = [
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "...", signature: "a".repeat(MIN_SIGNATURE_LENGTH) }],
        },
      ];
      expect(hasSignedThinkingInMessages(messages)).toBe(true);
    });

    it("returns false when thinking blocks are unsigned", () => {
      const messages = [
        { role: "assistant", content: [{ type: "thinking", thinking: "no sig" }] },
      ];
      expect(hasSignedThinkingInMessages(messages)).toBe(false);
    });
  });

  describe("generateSyntheticProjectId", () => {
    it("generates a string in expected format", () => {
      const id = generateSyntheticProjectId();
      expect(id).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]{5}$/);
    });

    it("generates unique IDs on each call", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 10; i++) {
        ids.add(generateSyntheticProjectId());
      }
      expect(ids.size).toBe(10);
    });
  });

  describe("MIN_SIGNATURE_LENGTH", () => {
    it("is 50", () => {
      expect(MIN_SIGNATURE_LENGTH).toBe(50);
    });
  });

  describe("transformSseLine", () => {
    const callTransformSseLine = (line: string) => {
      const store = createMockSignatureStore();
      const buffer = createMockThoughtBuffer();
      const sentBuffer = createMockThoughtBuffer();
      return transformSseLine(line, store, buffer, sentBuffer, defaultCallbacks, defaultOptions, { ...defaultDebugState });
    };

    it("returns empty lines unchanged", () => {
      expect(callTransformSseLine("")).toBe("");
      expect(callTransformSseLine("   ")).toBe("   ");
    });

    it("returns non-data lines unchanged", () => {
      expect(callTransformSseLine("event: message")).toBe("event: message");
      expect(callTransformSseLine(": heartbeat")).toBe(": heartbeat");
    });

    it("handles data: [DONE] unchanged", () => {
      expect(callTransformSseLine("data: [DONE]")).toBe("data: [DONE]");
    });

    it("handles invalid JSON gracefully", () => {
      expect(callTransformSseLine("data: not-json")).toBe("data: not-json");
      expect(callTransformSseLine("data: {invalid}")).toBe("data: {invalid}");
    });

    it("passes through valid JSON without thinking parts", () => {
      const payload = { candidates: [{ content: { parts: [{ text: "hello" }] } }] };
      const line = `data: ${JSON.stringify(payload)}`;
      const result = callTransformSseLine(line);
      expect(result).toContain("data:");
      expect(result).toContain("hello");
    });

    it("transforms thinking parts in streaming data", () => {
      const payload = {
        candidates: [{
          content: {
            parts: [{ thought: true, text: "reasoning..." }]
          }
        }]
      };
      const line = `data: ${JSON.stringify(payload)}`;
      const result = callTransformSseLine(line);
      expect(result).toContain("data:");
    });
  });

  describe("transformStreamingPayload", () => {
    it("handles empty string", () => {
      expect(transformStreamingPayload("")).toBe("");
    });

    it("handles single line without data prefix", () => {
      expect(transformStreamingPayload("event: ping")).toBe("event: ping");
    });

    it("handles multiple lines", () => {
      const input = "event: message\ndata: [DONE]\n";
      const result = transformStreamingPayload(input);
      expect(result).toContain("event: message");
      expect(result).toContain("data: [DONE]");
    });

    it("preserves line structure", () => {
      const input = "line1\nline2\nline3";
      const result = transformStreamingPayload(input);
      const lines = result.split("\n");
      expect(lines.length).toBe(3);
    });
  });

  describe("createStreamingTransformer", () => {
    it("returns a TransformStream", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      expect(transformer).toBeInstanceOf(TransformStream);
      expect(transformer.readable).toBeDefined();
      expect(transformer.writable).toBeDefined();
    });

    it("accepts optional signatureSessionKey", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks, { signatureSessionKey: "session-key" });
      expect(transformer).toBeInstanceOf(TransformStream);
    });

    it("accepts optional debugText", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks, { signatureSessionKey: "session-key", debugText: "debug info" });
      expect(transformer).toBeInstanceOf(TransformStream);
    });

    it("accepts cacheSignatures flag", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks, { signatureSessionKey: "session-key", cacheSignatures: true });
      expect(transformer).toBeInstanceOf(TransformStream);
    });

    it("processes chunks through the stream", async () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      
      const input = encoder.encode("data: [DONE]\n");
      const outputChunks: Uint8Array[] = [];
      
      const writer = transformer.writable.getWriter();
      const reader = transformer.readable.getReader();
      
      const readPromise = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outputChunks.push(value);
        }
      })();
      
      await writer.write(input);
      await writer.close();
      await readPromise;
      
      const output = outputChunks.map(chunk => decoder.decode(chunk)).join("");
      expect(output).toContain("[DONE]");
    });
  });

  describe("prepareAntigravityRequest", () => {
    const mockAccessToken = "test-token";
    const mockProjectId = "test-project";

    it("returns unchanged request for non-generative-language URLs", () => {
      const result = prepareAntigravityRequest(
        "https://example.com/api",
        { method: "POST" },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
      expect(result.request).toBe("https://example.com/api");
    });

    it("returns unchanged request for URLs without model pattern", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1/models",
        { method: "POST" },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("detects streaming from generateStreamContent action", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:streamGenerateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(true);
    });

    it("detects non-streaming from generateContent action", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("sets Authorization header with Bearer token", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("Authorization")).toBe("Bearer test-token");
    });

it("removes x-api-key header", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "x-api-key": "old-key" } },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-api-key")).toBeNull();
    });

    it("strips x-goog-api-key case-insensitively for antigravity headerStyle", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "X-Goog-Api-Key": "antigravity-oauth" } },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-goog-api-key")).toBeNull();
      expect(headers.get("Authorization")).toBe("Bearer test-token");
    });

    it("strips x-goog-api-key for gemini-cli headerStyle", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: [["x-goog-api-key", "antigravity-oauth"]] },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli"
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-goog-api-key")).toBeNull();
    });

    it("strips x-goog-api-key on generativelanguage URLs without a model action", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models",
        { method: "GET", headers: new Headers({ "x-goog-api-key": "antigravity-oauth" }) },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(result.request).toBe("https://generativelanguage.googleapis.com/v1beta/models");
      expect(headers.get("x-goog-api-key")).toBeNull();
    });

    it("leaves headers of non-generativelanguage requests untouched", () => {
      const result = prepareAntigravityRequest(
        "https://example.com/api",
        { method: "POST", headers: { "x-goog-api-key": "user-key", Authorization: "Bearer other" } },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(result.request).toBe("https://example.com/api");
      expect(headers.get("x-goog-api-key")).toBe("user-key");
      expect(headers.get("Authorization")).toBe("Bearer other");
    });

    it("sends only the current Hub User-Agent for antigravity, ignoring stored fingerprint agents", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({ contents: [] }),
          headers: { "X-Goog-Api-Client": "stale-client", "Client-Metadata": "{\"platform\":\"WINDOWS\"}" },
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
        false,
        {
          fingerprint: {
            deviceId: "device",
            sessionToken: "session",
            userAgent: "antigravity/1.18.3 windows/amd64",
            apiClient: "google-cloud-sdk vscode/1.96.0",
            clientMetadata: { ideType: "ANTIGRAVITY", platform: "WINDOWS", pluginType: "GEMINI" },
            createdAt: 0,
          },
        }
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("User-Agent")).toBe(getAntigravityUserAgent());
      expect(headers.get("User-Agent")).toMatch(/^antigravity\/hub\//);
      expect(headers.get("X-Goog-Api-Client")).toBeNull();
      expect(headers.get("Client-Metadata")).toBeNull();
    });

    it("routes antigravity to the daily non-sandbox host and gemini-cli to production by default", () => {
      const antigravity = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      expect(antigravity.request).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");

      const geminiCli = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli"
      );
      expect(geminiCli.request).toBe("https://cloudcode-pa.googleapis.com/v1internal:generateContent");
    });

    it.each([
      "claude-opus-5-5-high",
      "claude-sonnet-5-5-high",
      "gemini-4-argon-high",
      "gemini-4-hydrogen-high",
      "gpt-oss-120b-medium",
    ])("sends advertised model ID %s unchanged to Antigravity", (modelId) => {
      const result = prepareAntigravityRequest(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`,
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      expect(result.effectiveModel).toBe(modelId);
      expect(JSON.parse(result.init.body as string).model).toBe(modelId);
    });

    it("maps a collapsed Hydrogen model's selected variant to the backend tier ID", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-hydrogen:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            providerOptions: { google: { thinkingLevel: "high" } },
          }),
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      expect(result.effectiveModel).toBe("gemini-4-hydrogen-high");
      expect(JSON.parse(result.init.body as string).model).toBe("gemini-4-hydrogen-high");
    });

    it.each([
      ["antigravity-claude-sonnet-5-5", "low", "claude-sonnet-5-5-low", 8192],
      ["antigravity-claude-sonnet-5-5", "medium", "claude-sonnet-5-5-medium", 16384],
      ["antigravity-claude-opus-5-5", "high", "claude-opus-5-5-high", 32768],
    ] as const)("maps collapsed Claude 5.5 variant %s#%s to backend tier ID and snake_case thinkingConfig", (modelId, level, expectedBackend, expectedBudget) => {
      const result = prepareAntigravityRequest(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`,
        {
          method: "POST",
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            providerOptions: { google: { thinkingConfig: { includeThoughts: true, thinkingLevel: level } } },
          }),
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
      );
      expect(result.effectiveModel).toBe(expectedBackend);
      const parsedBody = JSON.parse(result.init.body as string) as {
        model: string;
        request: { generationConfig?: { thinkingConfig?: Record<string, unknown> } };
      };
      expect(parsedBody.model).toBe(expectedBackend);
      expect(parsedBody.request.generationConfig?.thinkingConfig).toEqual({
        include_thoughts: true,
        thinking_budget: expectedBudget,
      });
    });

    it("defaults a collapsed Hydrogen model without a variant to the low tier ID", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-hydrogen:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      expect(result.effectiveModel).toBe("gemini-4-hydrogen-low");
    });

    it("leaves the gemini-cli header style free of tiered catalog rewrites", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli"
      );
      expect(result.effectiveModel).toBe("gemini-3.8-flash-preview");
    });

    it("removes x-goog-user-project header for antigravity headerStyle", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "x-goog-user-project": "my-project" } },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-goog-user-project")).toBeNull();
    });

    it("removes x-goog-user-project header for gemini-cli headerStyle", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "x-goog-user-project": "my-project" } },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli"
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-goog-user-project")).toBeNull();
    });

    it("uses exact Code Assist headers for gemini-cli headerStyle", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli"
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("User-Agent")).toBe("google-api-nodejs-client/9.15.1");
      expect(headers.get("X-Goog-Api-Client")).toBe("gl-node/22.17.0");
      expect(headers.get("Client-Metadata")).toBe("ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI");
    });

    it("builds gemini-cli wrapped body without antigravity-only fields", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        "",
        undefined,
        "gemini-cli"
      );
      const parsed = JSON.parse(result.init.body as string);
      expect(parsed).toHaveProperty("project", "");
      expect(parsed).toHaveProperty("model");
      expect(parsed).toHaveProperty("request");
      expect(parsed.requestType).toBeUndefined();
      expect(parsed.userAgent).toBeUndefined();
      expect(parsed.requestId).toBeUndefined();
    });

    it("identifies Claude models correctly", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-sonnet-4-20250514:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.effectiveModel).toContain("claude");
    });

    it("identifies Gemini models correctly", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.effectiveModel).toContain("gemini");
    });

    it("uses custom endpoint override", () => {
      const customEndpoint = "https://custom.api.com";
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        customEndpoint
      );
      expect(result.endpoint).toContain(customEndpoint);
    });

    it("handles wrapped Antigravity body format", () => {
      const wrappedBody = {
        project: "my-project",
        request: { contents: [{ parts: [{ text: "Hello" }] }] }
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify(wrappedBody) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("handles unwrapped body format", () => {
      const unwrappedBody = {
        contents: [{ parts: [{ text: "Hello" }] }]
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify(unwrappedBody) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("does not add Claude auto-caching to wrapped request by default", () => {
      const wrappedBody = {
        project: "my-project",
        request: { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] }
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-3-7-sonnet:generateContent",
        { method: "POST", body: JSON.stringify(wrappedBody) },
        mockAccessToken,
        mockProjectId,
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.cache_control).toBeUndefined();
    });

    it("does not add Claude auto-caching to unwrapped request by default", () => {
      const unwrappedBody = {
        messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-3-7-sonnet:generateContent",
        { method: "POST", body: JSON.stringify(unwrappedBody) },
        mockAccessToken,
        mockProjectId,
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.cache_control).toBeUndefined();
    });

    it("adds Claude auto-caching when enabled", () => {
      const unwrappedBody = {
        messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-3-7-sonnet:generateContent",
        { method: "POST", body: JSON.stringify(unwrappedBody) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
        false,
        { claudePromptAutoCaching: true },
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.cache_control).toEqual({ type: "ephemeral" });
    });

    it("strips Claude thinking blocks when keep_thinking is false (unwrapped)", () => {
      const result = withKeepThinking(false, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              {
                role: "model",
                parts: [
                  {
                    thought: true,
                    text: "foreign-thought-unwrapped",
                    thoughtSignature: "f".repeat(MIN_SIGNATURE_LENGTH + 8),
                  },
                  { functionCall: { name: "weather", args: {} } },
                ],
              },
            ],
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const parts = wrapped.request.contents[0].parts as Array<Record<string, unknown>>;
      const thinkingParts = parts.filter((part) =>
        part.thought === true
        || part.type === "thinking"
        || part.type === "redacted_thinking"
        || part.type === "reasoning",
      );

      expect(thinkingParts).toHaveLength(0);
      expect(result.needsSignedThinkingWarmup).toBe(false);
    });

    it("strips Claude thinking blocks when keep_thinking is false (wrapped)", () => {
      const result = withKeepThinking(false, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            project: "my-project",
            request: {
              contents: [
                {
                  role: "model",
                  parts: [
                    {
                      thought: true,
                      text: "foreign-thought-wrapped",
                      thoughtSignature: "w".repeat(MIN_SIGNATURE_LENGTH + 8),
                    },
                    { functionCall: { name: "weather", args: {} } },
                  ],
                },
              ],
            },
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const parts = wrapped.request.contents[0].parts as Array<Record<string, unknown>>;
      const thinkingParts = parts.filter((part) =>
        part.thought === true
        || part.type === "thinking"
        || part.type === "redacted_thinking"
        || part.type === "reasoning",
      );

      expect(thinkingParts).toHaveLength(0);
      expect(result.needsSignedThinkingWarmup).toBe(false);
    });

    it("does not trust foreign Gemini thoughtSignature when keep_thinking is true", () => {
      const foreignSignature = "x".repeat(MIN_SIGNATURE_LENGTH + 8);
      const result = withKeepThinking(true, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              {
                role: "model",
                parts: [
                  {
                    thought: true,
                    text: "foreign-thought-keep-true",
                    thoughtSignature: foreignSignature,
                  },
                  { functionCall: { name: "weather", args: {} } },
                ],
              },
            ],
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const parts = wrapped.request.contents[0].parts as Array<Record<string, unknown>>;
      const thinkingBlock = parts.find((part) =>
        part.thought === true || part.type === "thinking" || part.type === "redacted_thinking",
      );
      const signature = typeof thinkingBlock?.signature === "string"
        ? thinkingBlock.signature
        : thinkingBlock?.thoughtSignature;

      expect(JSON.stringify(wrapped)).not.toContain(foreignSignature);
      if (thinkingBlock) {
        expect(signature).toBe(SKIP_THOUGHT_SIGNATURE);
      }
    });

    it("replaces foreign Claude signatures with sentinel when keep_thinking is true", () => {
      const foreignSignature = "y".repeat(MIN_SIGNATURE_LENGTH + 8);
      const result = withKeepThinking(true, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                role: "assistant",
                content: [
                  {
                    type: "thinking",
                    thinking: "foreign-message-thinking",
                    signature: foreignSignature,
                  },
                  {
                    type: "tool_use",
                    id: "tool-1",
                    name: "weather",
                    input: {},
                  },
                ],
              },
            ],
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const content = wrapped.request.messages[0].content as Array<Record<string, unknown>>;
      const thinkingBlock = content.find((block) => block.type === "thinking" || block.type === "redacted_thinking");

      expect(thinkingBlock).toBeTruthy();
      expect(thinkingBlock?.signature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(JSON.stringify(content)).not.toContain(foreignSignature);
      expect(result.needsSignedThinkingWarmup).toBe(false);
    });

    it("returns requestedModel matching URL model", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.requestedModel).toBe("gemini-2.5-flash");
    });

    it("handles empty body gracefully", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({}) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("handles minimal valid JSON body", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("removes contents entries with empty or invalid parts", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              { role: "user", parts: [] },
              { role: "model", parts: [null, { text: "kept" }] },
              { role: "user", parts: null },
            ],
            systemInstruction: {
              role: "user",
              parts: [null, { text: "system kept" }],
            },
          }),
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli",
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.contents).toHaveLength(1);
      expect(wrapped.request.contents[0]).toEqual({
        role: "model",
        parts: [{ text: "kept" }],
      });
      expect(wrapped.request.systemInstruction.parts).toEqual([{ text: "system kept" }]);
    });

    it("drops systemInstruction when all parts are invalid", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            systemInstruction: {
              role: "user",
              parts: [null],
            },
          }),
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli",
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.systemInstruction).toBeUndefined();
    });

    it("preserves headerStyle in response", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "gemini-cli"
      );
      expect(result.headerStyle).toBe("gemini-cli");
    });

    describe("Issue #103: model name transformation during quota fallback", () => {
      it("transforms gemini-3-flash-preview to gemini-3-flash for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3-flash");
      });

      it("transforms gemini-3-pro-preview to gemini-3-pro-low for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3-pro-low");
      });

      it("transforms gemini-3.1-pro-preview to gemini-3.1-pro-low for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3.1-pro-low");
      });

      it("transforms gemini-3.1-pro-preview-customtools to gemini-3.1-pro-low for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview-customtools:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3.1-pro-low");
      });

      it("transforms gemini-3-flash to gemini-3-flash-preview for gemini-cli headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "gemini-cli"
        );
        expect(result.effectiveModel).toBe("gemini-3-flash-preview");
      });

      it("transforms gemini-3-pro-low to gemini-3-pro-preview for gemini-cli headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-low:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "gemini-cli"
        );
        expect(result.effectiveModel).toBe("gemini-3-pro-preview");
      });

      it("transforms gemini-3.1-pro-low to gemini-3.1-pro-preview for gemini-cli headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-low:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "gemini-cli"
        );
        expect(result.effectiveModel).toBe("gemini-3.1-pro-preview");
      });

      it("keeps gemini-3.1-pro-preview-customtools unchanged for gemini-cli headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview-customtools:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "gemini-cli"
        );
        expect(result.effectiveModel).toBe("gemini-3.1-pro-preview-customtools");
      });

      it("keeps non-Gemini-3 models unchanged regardless of headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-2.5-flash");
      });
    });

  describe("claude thinkingConfig injection", () => {
    it("injects a default thinking config for thinking-suffixed opus ids", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
      );

      const request = JSON.parse(result.init.body as string).request;
      expect(request.generationConfig.thinkingConfig).toEqual({
        include_thoughts: true,
        thinking_budget: 32768,
      });
    });

    it("injects the same default for catalog-marked sonnet ids without a thinking suffix", () => {
      registerCatalogThinkingModelIds(["claude-sonnet-4-6"]);
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-sonnet-4-6:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
      );

      const request = JSON.parse(result.init.body as string).request;
      expect(request.generationConfig.thinkingConfig).toEqual({
        include_thoughts: true,
        thinking_budget: 16000,
      });
    });

    it("leaves claude ids the catalog does not mark as thinking untouched", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-plain-9-9:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
      );

      const request = JSON.parse(result.init.body as string).request;
      expect(request.generationConfig?.thinkingConfig).toBeUndefined();
    });
  });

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
        "x-opencode-client",
        "x-opencode-session-id",
        "x-opencode-project",
        "x-session-affinity",
        "x-session-id",
        "x-parent-session-id",
        "anthropic-beta",
        "x-goog-api-key",
        "x-custom-host",
      ]) {
        expect(headers.get(forbidden)).toBeNull();
      }
    });

    it("strips opencode and session control headers on non-model-action generativelanguage URLs", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models",
        {
          method: "GET",
          headers: {
            "x-api-key": "old-key",
            "x-goog-api-key": "sentinel",
            "x-goog-user-project": "my-project",
            "x-opencode-client": "cli",
            "X-Opencode-Session-Id": "ses_abc",
            "X-Session-Id": "ses_abc",
            "x-parent-session-id": "ses_parent",
          },
        },
        mockAccessToken,
        mockProjectId,
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("Authorization")).toBe(`Bearer ${mockAccessToken}`);
      for (const forbidden of [
        "x-api-key",
        "x-goog-api-key",
        "x-goog-user-project",
        "x-opencode-client",
        "x-opencode-session-id",
        "x-session-id",
        "x-parent-session-id",
      ]) {
        expect(headers.get(forbidden)).toBeNull();
      }
    });

    it("strips anthropic-beta alongside x-opencode-* and x-session-* on non-model-action generativelanguage URLs", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models",
        {
          method: "GET",
          headers: {
            "Anthropic-Beta": "interleaved-thinking-2025-05-14",
            "x-opencode-client": "cli",
            "X-Opencode-Project": "proj_123",
            "X-Session-Id": "ses_abc",
            "Accept": "application/json",
          },
        },
        mockAccessToken,
        mockProjectId,
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("Authorization")).toBe(`Bearer ${mockAccessToken}`);
      expect(headers.get("Accept")).toBe("application/json");
      for (const forbidden of [
        "anthropic-beta",
        "x-opencode-client",
        "x-opencode-project",
        "x-session-id",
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
      expect(result.projectId).toBe("rising-fact-p41fc");
      expect(result.sessionId).toContain(":default:");
      expect(result.sessionId).not.toContain("rising-fact-p41fc");
      expect(body.requestType).toBe("agent");
      expect(body.userAgent).toBe("antigravity");
      expect(body.requestId).toMatch(/^agent-/);
      expect(body.request.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(body.request.systemInstruction.parts[0].text).toContain("You are Antigravity");
      expect(body.request.systemInstruction.parts[0].text).not.toMatch(/running in OpenCode/i);
    });

    it("sanitizes the interleaved-thinking fingerprint in the final prepared Claude body", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-claude-sonnet-5-5:streamGenerateContent",
        {
          method: "POST",
          body: JSON.stringify({
            project: "",
            model: "claude-sonnet-5-5-medium",
            request: {
              systemInstruction: {
                parts: [
                  {
                    text:
                      "Interleaved thinking is enabled. You may think between tool calls and after receiving tool results " +
                      "before deciding the next action or final answer.",
                  },
                ],
              },
              contents: [{ role: "user", parts: [{ text: "hi" }] }],
            },
          }),
        },
        mockAccessToken,
        "",
      );
      const body = JSON.parse(result.init.body as string);
      const text = body.request.systemInstruction.parts[0].text as string;
      expect(text).not.toMatch(/interleaved thinking is enabled/i);
      expect(text).toContain("You may think between tool calls");
    });

    it("normalizes pre-wrapped (isWrapped) parts[] systemInstruction without double-prepending", () => {
      const first = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-high:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            project: "custom-proj",
            model: "gemini-4-hydrogen-high",
            request: {
              systemInstruction: { parts: [{ text: "Keep it brief." }] },
              contents: [{ role: "user", parts: [{ text: "hi" }] }],
            },
          }),
        },
        mockAccessToken,
        "",
      );
      const firstBody = JSON.parse(first.init.body as string);
      const firstText = firstBody.request.systemInstruction.parts[0].text as string;
      expect(firstText).toContain("You are Antigravity");
      expect(firstText).toContain("Keep it brief.");

      const second = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-high:generateContent",
        {
          method: "POST",
          body: JSON.stringify(firstBody),
        },
        mockAccessToken,
        "",
      );
      const secondBody = JSON.parse(second.init.body as string);
      const secondText = secondBody.request.systemInstruction.parts[0].text as string;
      expect(secondText.match(/You are Antigravity/g)).toHaveLength(1);
    });

  describe("transformAntigravityResponse", () => {
    it("injects [ThinkingResolution] details when debug_tui is enabled", async () => {
      initializeDebug({
        ...DEFAULT_CONFIG,
        debug: false,
        debug_tui: true,
      });

      const response = new Response(
        JSON.stringify({
          error: {
            code: 500,
            message: "Upstream error",
            status: "INTERNAL",
          },
        }),
        {
          status: 500,
          headers: { "content-type": "application/json" },
        },
      );

      const transformed = await transformAntigravityResponse(
        response,
        false,
        undefined,
        "gemini-2.5-pro",
        "test-project",
        "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:generateContent",
        "gemini-2.5-pro",
        "session-1",
        0,
        "summary",
        undefined,
        [
          "status=500 INTERNAL",
          "endpoint=https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:generateContent",
          "account=test@example.com",
        ],
      );

      const bodyText = await transformed.text();
      expect(bodyText).toContain("[ThinkingResolution]");
      expect(bodyText).toContain("status=500 INTERNAL");
      expect(bodyText).toContain("endpoint=https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:generateContent");
      expect(bodyText).toContain("account=test@example.com");

      initializeDebug(DEFAULT_CONFIG);
    });

    it("does not misclassify generic INVALID_ARGUMENT as thinking recovery from debug metadata", async () => {
      const response = new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "Request contains an invalid argument.",
            status: "INVALID_ARGUMENT",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );

      const transformed = await transformAntigravityResponse(
        response,
        true,
        undefined,
        "antigravity-claude-opus-4-6-thinking",
        "test-project",
        "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        "claude-opus-4-6-thinking",
        "session-1",
        0,
        "expected=1 found=0",
      );

      await expect(transformed.text()).resolves.toContain("Request contains an invalid argument.");
    });

    it("rethrows THINKING_RECOVERY_NEEDED for outer retry handling", async () => {
      const response = new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "Thinking must start with a thinking block before tool use.",
            status: "INVALID_ARGUMENT",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );

      await expect(
        transformAntigravityResponse(
          response,
          true,
          undefined,
          "antigravity-claude-opus-4-6-thinking",
          "test-project",
          "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse",
          "claude-opus-4-6-thinking",
          "session-1",
        ),
      ).rejects.toMatchObject({ message: "THINKING_RECOVERY_NEEDED" });
    });

  });
  });

  describe("SSE anomaly surfacing", () => {
    beforeEach(() => {
      vi.mocked(debugModule.debugLogToFile).mockClear();
    });

    it("rewrites a Google error event into a top-level Gemini response chunk", () => {
      const store = createMockSignatureStore();
      const buffer = createMockThoughtBuffer();
      const sentBuffer = createMockThoughtBuffer();
      const errorEvent = { error: { code: 429, message: "quota exceeded", status: "RESOURCE_EXHAUSTED" } };
      const result = transformSseLine(
        `data: ${JSON.stringify(errorEvent)}`,
        store, buffer, sentBuffer, defaultCallbacks, defaultOptions, { ...defaultDebugState },
      );

      const payload = JSON.parse(result.slice("data: ".length)) as {
        candidates: Array<{ finishReason?: string; content: { parts: Array<{ text: string }> } }>;
      };
      const text = payload.candidates[0]!.content.parts[0]!.text;
      expect(text).toContain("RESOURCE_EXHAUSTED");
      expect(text).toContain("quota exceeded");
      expect(payload.candidates[0]!.finishReason).toBe("STOP");
      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("upstream error event"));
    });

    it("logs unparseable data lines while passing them through", () => {
      const store = createMockSignatureStore();
      const buffer = createMockThoughtBuffer();
      const sentBuffer = createMockThoughtBuffer();
      const result = transformSseLine("data: {invalid", store, buffer, sentBuffer, defaultCallbacks, defaultOptions, { ...defaultDebugState });

      expect(result).toBe("data: {invalid");
      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("unparseable SSE line"));
    });

    it("logs a truncated stream when flush runs without usageMetadata", async () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const outputChunks: Uint8Array[] = [];

      const writer = transformer.writable.getWriter();
      const reader = transformer.readable.getReader();
      const readPromise = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outputChunks.push(value);
        }
      })();

      const partial = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "partial" }] } }] })}\n`;
      await writer.write(encoder.encode(partial));
      await writer.close();
      await readPromise;

      const output = outputChunks.map((chunk) => decoder.decode(chunk)).join("");
      expect(output).toContain("partial");
      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("without usageMetadata"));
      const dataLines = output
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
      const closing = dataLines[dataLines.length - 1] as {
        candidates?: Array<{ finishReason?: string; content?: { parts?: unknown[] } }>;
        usageMetadata?: { totalTokenCount?: number };
      };
      expect(closing.candidates?.[0]?.finishReason).toBe("STOP");
      expect(closing.candidates?.[0]?.content?.parts).toEqual([]);
      expect(closing.usageMetadata?.totalTokenCount).toBe(0);
    });

    it("emits diagnostic text and STOP finishReason when a stream ends completely empty", async () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      const decoder = new TextDecoder();
      const outputChunks: Uint8Array[] = [];

      const writer = transformer.writable.getWriter();
      const reader = transformer.readable.getReader();
      const readPromise = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outputChunks.push(value);
        }
      })();

      await writer.close();
      await readPromise;

      const output = outputChunks.map((chunk) => decoder.decode(chunk)).join("");
      const dataLines = output
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice("data: ".length)) as {
          candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { totalTokenCount?: number };
        });
      expect(dataLines).toHaveLength(1);
      expect(dataLines[0]?.candidates?.[0]?.finishReason).toBe("STOP");
      expect(dataLines[0]?.candidates?.[0]?.content?.parts?.[0]?.text).toContain("without emitting any content or finish reason");
      expect(dataLines[0]?.usageMetadata?.totalTokenCount).toBe(0);
    });

    it("caches thinking signatures for Gemini 4 streaming responses", async () => {
      const ssePayload = `data: ${JSON.stringify({
        response: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "reasoning step", thought: true },
                  { text: "", thoughtSignature: "sig_gemini4_abc123" },
                  { text: "done" },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
      })}\n\n`;
      const response = new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
      const transformed = await transformAntigravityResponse(
        response,
        true,
        undefined,
        "antigravity-gemini-4-argon",
        "test-project",
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        "gemini-4-argon-high",
        "session-g4-sig-test",
      );
      await transformed.text();
      expect(getCachedSignature("session-g4-sig-test", "reasoning step")).toBe("sig_gemini4_abc123");
      expect(debugModule.debugLogToFile).not.toHaveBeenCalledWith(expect.stringContaining("without usageMetadata"));
    });

    it("logs the real reason when the upstream stream errors mid-read", async () => {
      const encoder = new TextEncoder();
      // controller.error() discards already-enqueued chunks, so the source
      // must error on a LATER pull to simulate a mid-stream cut.
      let pulls = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(encoder.encode("data: partial\n"));
          } else {
            controller.error(new Error("connection reset upstream"));
          }
        },
      });
      const reader = wrapBodyWithAbortLogging(source).getReader();

      const first = await reader.read();
      expect(first.done).toBe(false);
      await expect(reader.read()).rejects.toThrow("connection reset upstream");
      await expect(reader.read()).rejects.toThrow("connection reset upstream");

      // The error reaches the SDK as the generic wrapper message; the debug
      // file must keep the real cause.
      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("stream aborted"));
      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("connection reset upstream"));
    });

    it("logs a consumer-side cancellation with its reason", async () => {
      const encoder = new TextEncoder();
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: chunk\n"));
        },
      });
      const reader = wrapBodyWithAbortLogging(source).getReader();

      await reader.read();
      await reader.cancel("user interrupted");

      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("stream cancelled"));
      expect(debugLogToFile).toHaveBeenCalledWith(expect.stringContaining("user interrupted"));
    });

    it("treats empty-text parts as lacking content in flush", async () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const outputChunks: Uint8Array[] = [];

      const writer = transformer.writable.getWriter();
      const reader = transformer.readable.getReader();
      const readPromise = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outputChunks.push(value);
        }
      })();

      await writer.write(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "" }] } }] })}\n`));
      await writer.close();
      await readPromise;

      const output = outputChunks.map((chunk) => decoder.decode(chunk)).join("");
      expect(output).toContain("without emitting any content or finish reason");
    });
  });

  describe("probeStreamingResponseForEmpty", () => {
    it("detects usageMetadata-only SSE streams without finishReason as empty", async () => {
      const ssePayload = `data: ${JSON.stringify({
        response: {
          usageMetadata: { promptTokenCount: 478552, totalTokenCount: 478552 },
          modelVersion: "gemini-4-hydrogen-low",
        },
      })}\n\n`;
      const response = new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

      const result = await probeStreamingResponseForEmpty(response);
      expect(result.empty).toBe(true);
    });

    it("detects empty text parts + synthetic/bare STOP without output as empty", async () => {
      const ssePayload = `data: ${JSON.stringify({
        response: {
          candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 100, totalTokenCount: 100 },
        },
      })}\n\n`;
      const response = new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

      const result = await probeStreamingResponseForEmpty(response);
      expect(result.empty).toBe(true);
    });

    it("resolves non-empty immediately on first meaningful chunk and replays buffered prefix in real time", async () => {
      const encoder = new TextEncoder();
      let enqueueSecond!: () => void;
      let closeStream!: () => void;

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ response: { usageMetadata: { promptTokenCount: 100 } } })}\n\n`),
          );
          enqueueSecond = () => {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "hello" }] } }] } })}\n\n`),
            );
          };
          closeStream = () => {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: " world" }] }, finishReason: "STOP" }] } })}\n\n`),
            );
            controller.close();
          };
        },
      });

      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

      const probePromise = probeStreamingResponseForEmpty(response);
      // Emit meaningful chunk BEFORE closing stream — probe must resolve without waiting for EOF.
      await new Promise((r) => setTimeout(r, 10));
      enqueueSecond();
      const probed = await probePromise;
      expect(probed.empty).toBe(false);

      // Now close stream with trailing chunk and verify full byte-for-byte replay.
      closeStream();
      const fullText = await probed.response.text();
      expect(fullText).toContain('"promptTokenCount":100');
      expect(fullText).toContain('"text":"hello"');
      expect(fullText).toContain('"text":" world"');
    });

    it("passes through upstream mid-stream error events and SAFETY finish reasons as non-empty", async () => {
      const errorRes = new Response(`data: ${JSON.stringify({ error: { code: 500, message: "boom" } })}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
      expect((await probeStreamingResponseForEmpty(errorRes)).empty).toBe(false);

      const safetyRes = new Response(
        `data: ${JSON.stringify({ response: { candidates: [{ finishReason: "SAFETY" }] } })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
      expect((await probeStreamingResponseForEmpty(safetyRes)).empty).toBe(false);
    });
  });
});
