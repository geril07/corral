import { z } from "zod";

const OpenCodeProviderList = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
    }),
  ),
});

/** OpenCode's `/api/provider` entries carry the catalog display name (from models.dev). */
export function openCodeProviderNames(body: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const parsed = OpenCodeProviderList.safeParse(body);
  if (!parsed.success) return names;
  for (const provider of parsed.data.data) {
    const name = provider.name.trim();
    if (name !== "") names.set(provider.id, name);
  }
  return names;
}

export function withProviderName<T extends { provider: string | null }>(
  model: T,
  names: ReadonlyMap<string, string>,
): T & { providerName?: string } {
  const providerName = model.provider === null ? undefined : names.get(model.provider);
  return providerName === undefined || providerName === "" ? model : { ...model, providerName };
}
