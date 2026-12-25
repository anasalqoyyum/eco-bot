import type { CapabilityProvider, ModelSelection } from "./t3.ts";

export type ModelResolution =
  | { readonly ok: true; readonly selection: ModelSelection }
  | { readonly ok: false; readonly error: string };

interface ModelCandidate {
  readonly providerInstanceId: string;
  readonly providerName: string;
  readonly id: string;
  readonly label: string | null;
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
  const active = enabledProviders(providers);
  const candidates: ModelCandidate[] = active.flatMap((provider) =>
    provider.models.map((model) => ({
      providerInstanceId: provider.providerInstanceId,
      providerName: provider.displayName ?? provider.providerInstanceId,
      id: model.id,
      label: model.label ?? null,
    })),
  );
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();

  // 1. Exact `<providerInstanceId>/<modelId>` match.
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const providerQuery = trimmed.slice(0, slash).toLowerCase();
    const modelQuery = trimmed.slice(slash + 1).toLowerCase();
    const exact = candidates.filter(
      (candidate) =>
        candidate.providerInstanceId.toLowerCase() === providerQuery &&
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
