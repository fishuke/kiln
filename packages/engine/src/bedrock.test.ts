import { describe, expect, it } from "vitest";
import { bedrockHosts } from "./bedrock";

describe("bedrockHosts", () => {
  it("names nothing without Bedrock credentials", () => {
    expect(bedrockHosts({ ANTHROPIC_API_KEY: "sk-ant", AWS_REGION: "eu-central-1" })).toEqual([]);
  });

  it("names the Bedrock hosts of the run's region", () => {
    expect(bedrockHosts({ AWS_BEARER_TOKEN_BEDROCK: "k", AWS_DEFAULT_REGION: "eu-west-1" })).toEqual([
      "bedrock-runtime.eu-west-1.amazonaws.com",
      "bedrock.eu-west-1.amazonaws.com",
      "bedrock-mantle.eu-west-1.api.aws",
    ]);
  });

  it("uses us-east-1 without a region, as Claude Code does, and adds the small model's region", () => {
    expect(bedrockHosts({ CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: "us-west-2" })).toEqual([
      "bedrock-runtime.us-east-1.amazonaws.com",
      "bedrock.us-east-1.amazonaws.com",
      "bedrock-mantle.us-east-1.api.aws",
      "bedrock-runtime.us-west-2.amazonaws.com",
      "bedrock.us-west-2.amazonaws.com",
      "bedrock-mantle.us-west-2.api.aws",
    ]);
  });

  it("ignores a value that is not a region name", () => {
    expect(bedrockHosts({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "evil.example.com/" })).toEqual([
      "bedrock-runtime.us-east-1.amazonaws.com",
      "bedrock.us-east-1.amazonaws.com",
      "bedrock-mantle.us-east-1.api.aws",
    ]);
  });
});
