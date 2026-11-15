import { describe, expect, it } from "vitest";
import {
  MODEL_CONFIG,
  MODEL_NAMES,
  responseEntriesForDisplay,
} from "@/constants/modelNames";

describe("comparison model ids", () => {
  it("offers exactly the four models confirmed on 2026-11-14", () => {
    expect(MODEL_NAMES.map(({ value }) => value)).toEqual([
      "gpt-6.1-sol",
      "claude-opus-5-5",
      "gemini-4-argon",
      "grok-4.7",
    ]);
    expect(
      Object.values(MODEL_CONFIG).map((config) => config.modelId)
    ).toEqual(["gpt-6.1-sol", "claude-opus-5-5", "gemini-4-argon", "grok-4.7"]);
  });

  it("calls Grok by its native xAI id, not a gateway alias", () => {
    expect(MODEL_CONFIG["grok-4.7"]).toMatchObject({
      label: "Grok 4.7",
      provider: "xai",
      modelId: "grok-4.7",
      apiKeyProp: "xai",
      envKey: "XAI_API_KEY",
    });
  });

  it("has no Mistral provider", () => {
    expect(
      Object.values(MODEL_CONFIG).map((config) => config.provider)
    ).toEqual(["openai", "anthropic", "google", "xai"]);
  });
});

describe("saved response display", () => {
  it("lists current models first, then labels responses from earlier lineups", () => {
    expect(
      responseEntriesForDisplay([
        "mistral-small-latest",
        "grok-4.7",
        "gemini-4-argon",
        "gpt-5.5",
        "gpt-6.1-sol",
        "unknown-model",
      ])
    ).toEqual([
      { key: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { key: "gemini-4-argon", label: "Gemini 4 Argon" },
      { key: "grok-4.7", label: "Grok 4.7" },
      { key: "mistral-small-latest", label: "Mistral Small" },
      { key: "gpt-5.5", label: "GPT-5.5" },
      { key: "unknown-model", label: "unknown-model" },
    ]);
  });
});
