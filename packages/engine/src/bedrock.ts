/** Region names as AWS spells them (eu-central-1, us-gov-west-1); anything else is ignored. */
const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;

/**
 * The Amazon Bedrock hosts a run with Bedrock credentials needs: the Invoke API (bedrock-runtime), the control
 * plane Claude Code lists inference profiles on (bedrock) and the Mantle endpoint (Codex's `amazon-bedrock`
 * provider). The region is the one the harnesses resolve: AWS_REGION, else AWS_DEFAULT_REGION, else us-east-1.
 */
export function bedrockHosts(env: Record<string, string | undefined>): string[] {
  if (!env.CLAUDE_CODE_USE_BEDROCK && !env.CLAUDE_CODE_USE_MANTLE && !env.AWS_BEARER_TOKEN_BEDROCK) return [];
  const valid = (r: string | undefined) => (r && REGION.test(r) ? r : undefined);
  const region = valid(env.AWS_REGION) ?? valid(env.AWS_DEFAULT_REGION) ?? "us-east-1";
  const regions = [...new Set([region, valid(env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION) ?? region])];
  return regions.flatMap((r) => [`bedrock-runtime.${r}.amazonaws.com`, `bedrock.${r}.amazonaws.com`, `bedrock-mantle.${r}.api.aws`]);
}

/** The runner with its run's Bedrock hosts added to its egress allowlist. */
export function withBedrockEgress<R extends { egress?: string[] }>(runner: R, env: Record<string, string | undefined>): R {
  const hosts = bedrockHosts(env);
  return hosts.length ? { ...runner, egress: [...new Set([...(runner.egress ?? []), ...hosts])] } : runner;
}
