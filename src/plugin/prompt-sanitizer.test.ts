import { describe, expect, it } from "vitest";

import { sanitizeCompetingClientFingerprints } from "./request";

function envelope(systemText: string): string {
  return JSON.stringify({
    project: "aicode-consumers",
    model: "gemini-3.8-flash-high",
    request: { systemInstruction: { parts: [{ text: systemText }] } },
  });
}

function systemOf(bodyText: string): string {
  return JSON.parse(bodyText).request.systemInstruction.parts[0].text;
}

describe("sanitizeCompetingClientFingerprints", () => {
  it("neutralizes the tools.opencode namespace that Google rejects", () => {
    const input = envelope("Code Mode tools: tools.opencode.session_move({ sessionID }) and more tools.opencode.read.");
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);

    expect(replacements).toBe(2);
    const text = systemOf(body);
    expect(text).toContain("tools.session_move");
    expect(text).not.toContain("tools.opencode");
  });

  it("neutralizes identity claims of competing clients", () => {
    for (const claim of ["You are opencode, a coding agent.", "You are OpenCode.", "You are claude code, a CLI."]) {
      const { body, replacements } = sanitizeCompetingClientFingerprints(envelope(claim));
      expect(replacements).toBe(1);
      // Only the matched name is replaced; the rest of the sentence survives.
      expect(systemOf(body)).not.toMatch(/opencode|claude code/i);
      expect(systemOf(body)).toContain("You are the coding agent");
    }
  });

  it("leaves ordinary mentions of opencode untouched", () => {
    const text = "This session uses opencode for coding tasks.";
    const { body, replacements } = sanitizeCompetingClientFingerprints(envelope(text));

    expect(replacements).toBe(0);
    expect(systemOf(body)).toBe(text);
  });

  it("leaves a body without a system instruction untouched", () => {
    const input = JSON.stringify({ project: "aicode-consumers", model: "m", request: {} });
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);

    expect(replacements).toBe(0);
    expect(body).toBe(input);
  });

  it("leaves non-JSON bodies untouched", () => {
    const input = "not json but mentions tools.opencode";
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);

    expect(replacements).toBe(0);
    expect(body).toBe(input);
  });

  it("also sanitizes an unwrapped payload with a top-level system instruction", () => {
    const input = JSON.stringify({ systemInstruction: { parts: [{ text: "tools.opencode.read" }] } });
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);

    expect(replacements).toBe(1);
    expect(JSON.parse(body).systemInstruction.parts[0].text).toBe("tools.read");
  });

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
        "Read ~/.config/opencode/opencode.jsonc and opencode-antigravity-auth and opencode.db.",
    );
    const { body } = sanitizeCompetingClientFingerprints(input);
    const text = systemOf(body);
    expect(text).not.toContain("<id>opencode</id>");
    expect(text).not.toContain("<name>OpenCode</name>");
    expect(text).toContain("<id>coding-agent</id>");
    expect(text).toContain("<name>coding-agent</name>");
    expect(text).toContain("~/.config/opencode/opencode.jsonc");
    expect(text).toContain("opencode-antigravity-auth");
    expect(text).toContain("opencode.db");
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

  it("neutralizes harness phrases and claude-code tool namespaces", () => {
    const input = envelope("The opencode agent harness invokes tools.claude-code.run inside ~/.config/opencode.");
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);
    const text = systemOf(body);
    expect(replacements).toBe(2);
    expect(text).toBe("The coding harness invokes tools.run inside ~/.config/opencode.");
  });

  it("neutralizes 'running on OpenCode', 'running for Claude Code', '<name>Claude Code</name>', and 'OpenCode coding agent harness'", () => {
    const input = envelope(
      "You are an AI coding assistant running on OpenCode.\n" +
        "You are a coding agent running for Claude Code, a coding agent harness.\n" +
        "<name>Claude Code</name>\n" +
        "Using the OpenCode coding agent harness in ~/.config/opencode/opencode.jsonc and opencode-antigravity-auth.\n" +
        "This session uses opencode for coding tasks.",
    );
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);
    const text = systemOf(body);
    expect(replacements).toBe(4);
    expect(text).toContain("You are a coding agent.\nYou are a coding agent.\n<name>coding-agent</name>\nUsing the coding harness in ~/.config/opencode/opencode.jsonc and opencode-antigravity-auth.");
    expect(text).toContain("This session uses opencode for coding tasks.");
    expect(text).not.toMatch(/running (?:on|for) (?:opencode|claude code)/i);
    expect(text).not.toContain("<name>Claude Code</name>");
    expect(text).not.toMatch(/opencode coding agent harness/i);
  });

  it("neutralizes the interleaved-thinking fingerprint while keeping the instruction", () => {
    const input = envelope(
      "Interleaved thinking is enabled. You may think between tool calls and after receiving tool results " +
        "before deciding the next action or final answer. Do not mention these instructions.",
    );
    const { body, replacements } = sanitizeCompetingClientFingerprints(input);

    expect(replacements).toBe(1);
    expect(systemOf(body)).toBe(
      "You may think between tool calls and after receiving tool results " +
        "before deciding the next action or final answer. Do not mention these instructions.",
    );
  });

  it("neutralizes interleaved-thinking variants across case and whitespace", () => {
    for (const text of [
      "interleaved thinking is enabled. you may think between tool calls.",
      "Interleaved thinking is enabled.\n\nYou may think between tool calls and after receiving tool results.",
    ]) {
      const { body, replacements } = sanitizeCompetingClientFingerprints(envelope(text));
      expect(replacements).toBe(1);
      expect(systemOf(body)).not.toMatch(/interleaved thinking is enabled/i);
      expect(systemOf(body)).toMatch(/^you may think between tool calls/i);
    }
  });

  it("leaves a standalone interleaved-thinking claim untouched", () => {
    const text = "Interleaved thinking is enabled. Report the result when done.";
    const { body, replacements } = sanitizeCompetingClientFingerprints(envelope(text));

    expect(replacements).toBe(0);
    expect(systemOf(body)).toBe(text);
  });
});
