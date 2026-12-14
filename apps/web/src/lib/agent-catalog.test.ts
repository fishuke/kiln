import { describe, expect, it } from "vitest";
import { modelLabel, modelsFor } from "./agent-catalog";

describe("modelsFor", () => {
  const bedrock = ["openai.gpt-6.3-astra", "global.openai.gpt-6.3-astra"];

  it("offers GPT-6.3 Astra on Amazon Bedrock to Codex", () => {
    const ids = modelsFor("codex").map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(bedrock));
    expect(modelLabel("openai.gpt-6.3-astra")).toBe("gpt-6.3 astra (Bedrock)");
    expect(modelLabel("global.openai.gpt-6.3-astra")).toBe("gpt-6.3 astra (Bedrock, global)");
  });

  it("does not offer Bedrock OpenAI models to the other harnesses", () => {
    for (const harness of ["claude-code", "opencode", "gemini", "pi"]) {
      const ids = modelsFor(harness).map((m) => m.id);
      for (const id of bedrock) expect(ids).not.toContain(id);
    }
  });
});
