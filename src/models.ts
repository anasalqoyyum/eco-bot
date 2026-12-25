import type { ModelPreference, RuntimeMode } from "./config.ts";
import type { CapabilityProvider, ModelSelection } from "./t3.ts";

const EFFORT_OPTION_IDS = ["effort", "thought_level", "reasoningEffort"] as const;
const MODE_ORDER: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

/**
 * Picks the highest runtime mode offered by a provider that does not exceed `requested`.
 * When `t3_thread_launch` rejects a mode, parses the `Use one of: ...` list from the error.
 */
export function fallbackRuntimeModeFromError(
  requested: RuntimeMode,
  errorMessage: string,
): RuntimeMode | undefined {
  if (!/does not offer runtime mode/i.test(errorMessage)) return undefined;
  const match = /Use one of:\s*([^.\n]+)/i.exec(errorMessage);
  if (match === null) return undefined;
  const offered = new Set(
    match[1]!
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
  const requestedIndex = MODE_ORDER.indexOf(requested);
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const candidate = MODE_ORDER[index]!;
    if (offered.has(candidate)) return candidate;
  }
  return undefined;
}

const USAGE_LIMIT_PATTERN =
  /\b(rate[- ]?limit|usage[- ]?limit|quota|out of credits?|insufficient[_ ]credits?|credits? exhausted|capacity|too many requests|429|limit reached|usage empty|usage exhausted)\b/i;

export type ModelResolution =
  | { readonly ok: true; readonly selection: ModelSelection }
  | { readonly ok: false; readonly error: string };

export interface ResolvedFallbackModel {
  readonly selection: ModelSelection;
  readonly display: string;
}

interface ModelCandidate {
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly providerName: string;
  readonly id: string;
  readonly label: string | null;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly values: ReadonlyArray<string | boolean>;
  }>;
}

export function isUsageLimitError(text: string | undefined): boolean {
  return text !== undefined && USAGE_LIMIT_PATTERN.test(text);
}

export function enabledProviders(
  providers: ReadonlyArray<CapabilityProvider>,
): CapabilityProvider[] {
  return providers.filter(
    (provider) =>
      provider.models.length > 0 &&
      !provider.constraints.some((constraint) => /disabled/i.test(constraint)),
  );
}

function toCandidates(providers: ReadonlyArray<CapabilityProvider>): ModelCandidate[] {
  return enabledProviders(providers).flatMap((provider) =>
    provider.models.map((model) => ({
      providerInstanceId: provider.providerInstanceId,
      driverKind: provider.driverKind,
      providerName: provider.displayName ?? provider.providerInstanceId,
      id: model.id,
      label: model.label ?? null,
      options: model.options ?? [],
    })),
  );
}

export function formatOfferedModels(providers: ReadonlyArray<CapabilityProvider>): string {
  const active = enabledProviders(providers);
  if (active.length === 0) return "- no models available";
  return active
    .map((provider) => {
      const heading = provider.displayName
        ? `**${provider.displayName}** (\`${provider.providerInstanceId}\`)`
        : `\`${provider.providerInstanceId}\``;
      const models = provider.models.map((model) => `\`${model.id}\``).join(", ");
      const more =
        provider.omittedModels && provider.omittedModels > 0
          ? ` (+${provider.omittedModels} more)`
          : "";
      return `- ${heading}: ${models}${more}`;
    })
    .join("\n");
}

export function resolveModelSelection(
  query: string,
  providers: ReadonlyArray<CapabilityProvider>,
  machine: string,
  catalogForError: ReadonlyArray<CapabilityProvider> = providers,
): ModelResolution {
  const candidates = toCandidates(providers);
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();

  // 1. Exact `<providerInstanceId>/<modelId>` match.
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const providerQuery = trimmed.slice(0, slash).toLowerCase();
    const modelQuery = trimmed.slice(slash + 1).toLowerCase();
    const exact = candidates.filter(
      (candidate) =>
        (candidate.providerInstanceId.toLowerCase() === providerQuery ||
          candidate.providerName.toLowerCase() === providerQuery) &&
        candidate.id.toLowerCase() === modelQuery,
    );
    if (exact.length === 1) {
      return {
        ok: true,
        selection: { instanceId: exact[0]!.providerInstanceId, model: exact[0]!.id },
      };
    }
  }

  // 2. Exact model ID match across enabled providers.
  const byId = candidates.filter((candidate) => candidate.id.toLowerCase() === lower);
  if (byId.length === 1) {
    return {
      ok: true,
      selection: { instanceId: byId[0]!.providerInstanceId, model: byId[0]!.id },
    };
  }
  if (byId.length > 1) {
    const choices = byId
      .map((candidate) => `- \`${candidate.providerInstanceId}/${candidate.id}\``)
      .join("\n");
    return {
      ok: false,
      error: `Model "${trimmed}" is offered by ${byId.length} providers on **${machine}**. Specify one as \`<provider>/<model>\`:\n${choices}`,
    };
  }

  // 3. Exact label match across enabled providers.
  const byLabel = candidates.filter(
    (candidate) => candidate.label !== null && candidate.label.toLowerCase() === lower,
  );
  if (byLabel.length === 1) {
    return {
      ok: true,
      selection: { instanceId: byLabel[0]!.providerInstanceId, model: byLabel[0]!.id },
    };
  }
  if (byLabel.length > 1) {
    const choices = byLabel
      .map((candidate) => `- \`${candidate.providerInstanceId}/${candidate.id}\``)
      .join("\n");
    return {
      ok: false,
      error: `Model "${trimmed}" matches ${byLabel.length} providers on **${machine}**. Specify one as \`<provider>/<model>\`:\n${choices}`,
    };
  }

  return {
    ok: false,
    error: `Model "${trimmed}" is not offered on **${machine}**. Offered models:\n${formatOfferedModels(catalogForError)}`,
  };
}

function buildOptions(
  candidate: ModelCandidate,
  preference: ModelPreference,
): Record<string, string | boolean> | undefined {
  const options: Record<string, string | boolean> = { ...preference.options };
  if (preference.effort !== undefined) {
    const wanted = preference.effort.toLowerCase();
    for (const optionId of EFFORT_OPTION_IDS) {
      const option = candidate.options.find((entry) => entry.id === optionId);
      if (option === undefined) continue;
      const matchedValue = option.values.find(
        (value): value is string => typeof value === "string" && value.toLowerCase() === wanted,
      );
      if (matchedValue !== undefined && !Object.hasOwn(options, optionId)) {
        options[optionId] = matchedValue;
        break;
      }
    }
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

function matchesProvider(candidate: ModelCandidate, providerQuery: string): boolean {
  const lower = providerQuery.toLowerCase();
  return (
    candidate.providerInstanceId.toLowerCase() === lower ||
    candidate.providerName.toLowerCase() === lower ||
    candidate.driverKind.toLowerCase() === lower
  );
}

/** Resolves an ordered fallback chain against the target machine's offered providers. */
export function resolveModelChain(
  preferences: ReadonlyArray<ModelPreference>,
  providers: ReadonlyArray<CapabilityProvider>,
): ResolvedFallbackModel[] {
  const candidates = toCandidates(providers);
  const resolved: ResolvedFallbackModel[] = [];
  const seen = new Set<string>();

  for (const preference of preferences) {
    let providerQuery = preference.provider?.trim();
    let modelQuery = preference.model.trim();
    const slash = modelQuery.indexOf("/");
    if (providerQuery === undefined && slash > 0) {
      const maybeProvider = modelQuery.slice(0, slash);
      const maybeModel = modelQuery.slice(slash + 1);
      if (candidates.some((candidate) => matchesProvider(candidate, maybeProvider))) {
        providerQuery = maybeProvider;
        modelQuery = maybeModel;
      }
    }

    const pool =
      providerQuery === undefined
        ? candidates
        : candidates.filter((candidate) => matchesProvider(candidate, providerQuery));
    const lowerModel = modelQuery.toLowerCase();
    const match =
      pool.find((candidate) => candidate.id.toLowerCase() === lowerModel) ??
      pool.find(
        (candidate) => candidate.label !== null && candidate.label.toLowerCase() === lowerModel,
      );
    if (match === undefined) continue;

    const options = buildOptions(match, preference);
    const key = `${match.providerInstanceId}/${match.id}:${JSON.stringify(options ?? {})}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const effortLabel = preference.effort ? ` (${preference.effort})` : "";
    resolved.push({
      selection: {
        instanceId: match.providerInstanceId,
        model: match.id,
        ...(options === undefined ? {} : { options }),
      },
      display: `${match.id}${effortLabel}`,
    });
  }
  return resolved;
}
