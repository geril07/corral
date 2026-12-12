import type { ChatModel } from "@corral/protocol/chat";
import {
  modelKey,
  modelVisible,
  orderModels,
  providerDenied,
  setModelVisible,
  setProviderVisible,
  toggleModelFavorite,
  matchesModel,
  type ModelPolicy,
} from "@corral/protocol/models";
import { useState } from "react";
import {
  Button,
  Checkbox,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  Input,
  Icon,
  useTruncatedText,
} from "../../common/ui/index.ts";
// launch-choice is a leaf that imports no settings, so this avoids a settings/index cycle.
// oxlint-disable-next-line import/no-restricted-imports -- avoids a settings/index cycle
import { CONFIGURED_DEFAULT } from "../sessions/launch-choice.ts";
function ModelName({ name }: { name: string }) {
  const { observe, clipped } = useTruncatedText(name);
  return (
    <span ref={observe} className="block min-w-0 truncate" title={clipped ? name : undefined}>
      {name}
    </span>
  );
}

function moveOrder<T>(
  configured: readonly T[],
  displayed: readonly T[],
  value: T,
  direction: -1 | 1,
  key: (item: T) => string,
): T[] {
  const index = displayed.findIndex((item) => key(item) === key(value));
  const neighbor = displayed[index + direction];
  if (index < 0 || neighbor === undefined) return [...configured];
  const next = [...configured];
  const keys = new Set(next.map(key));
  for (const item of displayed) {
    if (!keys.has(key(item))) {
      next.push(item);
      keys.add(key(item));
    }
  }
  const from = next.findIndex((item) => key(item) === key(value));
  const to = next.findIndex((item) => key(item) === key(neighbor));
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

function OrderButtons({
  label,
  index,
  count,
  disabled,
  onMove,
}: {
  label: string;
  index: number;
  count: number;
  disabled: boolean;
  onMove: (direction: -1 | 1) => void;
}) {
  return (
    <div className="flex shrink-0" role="group" aria-label={`Order ${label}`}>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={`Move ${label} up`}
        disabled={disabled || index <= 0}
        onClick={() => onMove(-1)}
      >
        <Icon name="up" size="chrome" />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={`Move ${label} down`}
        disabled={disabled || index < 0 || index >= count - 1}
        onClick={() => onMove(1)}
      >
        <Icon name="down" size="chrome" />
      </Button>
    </div>
  );
}

interface PolicyControls {
  policy: ModelPolicy;
  setPolicy: (next: ModelPolicy) => void;
  disabled: boolean;
}
export function ModelPolicyList({
  catalog,
  loaded,
  status,
  configuredDefault,
  failed,
  refreshing,
  refresh,
  policy,
  setPolicy,
  disabled,
  visibleCount,
}: PolicyControls & {
  visibleCount: number;
  catalog: readonly ChatModel[];
  loaded: boolean;
  status: string;
  configuredDefault?: ChatModel | undefined;
  failed: boolean;
  refreshing: boolean;
  refresh: () => void;
}) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<string>();
  const [view, setView] = useState("all");
  const catalogOrder = orderModels({ ...policy, favorites: [] }, catalog);
  const providerModels = new Map<string | null, ChatModel[]>();
  const modelIndices = new Map<string, number>();
  for (const model of catalogOrder) {
    let group = providerModels.get(model.provider);
    if (!group) {
      group = [];
      providerModels.set(model.provider, group);
    }
    modelIndices.set(modelKey(model), group.length);
    group.push(model);
  }
  const favoriteKeys = new Set(policy.favorites.map(modelKey));
  const favoriteModels = orderModels(policy, catalog).filter((model) =>
    favoriteKeys.has(modelKey(model)),
  );
  const favoriteIndices = new Map(favoriteModels.map((model, index) => [modelKey(model), index]));
  const providers = [...new Set(catalogOrder.map((model) => model.provider))];
  const selectedProvider = providers.some((p) => JSON.stringify(p) === provider)
    ? provider
    : undefined;
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = (view === "favorites" ? orderModels(policy, catalog) : catalogOrder).filter(
    (m) =>
      (selectedProvider === undefined || JSON.stringify(m.provider) === selectedProvider) &&
      terms.every((term) =>
        (m.name + " " + m.id + " " + (m.provider ?? "")).toLowerCase().includes(term),
      ) &&
      (view === "all" ||
        (view === "visible" && modelVisible(policy, m)) ||
        (view === "hidden" && !modelVisible(policy, m)) ||
        (view === "favorites" && policy.favorites.some((f) => modelKey(f) === modelKey(m)))),
  );
  const orderingDisabled = disabled || terms.length > 0;
  return (
    <>
      <div className="flex shrink-0 items-center gap-2">
        <Input
          aria-label="Find models"
          placeholder="Find models, IDs or providers…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Combobox
          items={["all", "visible", "hidden", "favorites"]}
          value={view}
          onValueChange={(value) => value && setView(value)}
        >
          <ComboboxButton aria-label="Model rows">{view}</ComboboxButton>
          <ComboboxContent>
            <ComboboxList>
              {["all", "visible", "hidden", "favorites"].map((v) => (
                <ComboboxItem key={v} value={v}>
                  {v}
                </ComboboxItem>
              ))}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <Button size="sm" variant="ghost" disabled={refreshing} onClick={refresh}>
          {failed ? "Retry" : "Refresh"}
        </Button>
      </div>
      {status && (
        <p className="m-0 shrink-0 text-xs text-muted-foreground" role="status">
          {status}
        </p>
      )}
      <p className="m-0 shrink-0 text-xs text-muted-foreground">
        Use the arrows to order providers and models. Choose Favorites to order favorites
        separately. Clear search to change order.
      </p>
      <div className="flex min-h-32 flex-1 overflow-hidden rounded-lg border border-border">
        <ProviderRows
          providers={providers}
          providerModels={providerModels}
          selectedProvider={selectedProvider}
          setProvider={setProvider}
          policy={policy}
          setPolicy={setPolicy}
          disabled={disabled}
          orderingDisabled={orderingDisabled}
        />
        <div
          className="min-w-0 flex-1 overflow-y-auto"
          aria-label="Catalog models"
          aria-busy={refreshing}
        >
          {!loaded ? (
            <p className="p-3 text-xs text-muted-foreground">Loading is not an empty catalog.</p>
          ) : failed && catalog.length === 0 ? null : rows.length === 0 ? (
            <div className="p-3 text-xs text-muted-foreground">
              {query ? (
                <>
                  No matches.{" "}
                  <Button size="sm" variant="ghost" onClick={() => setQuery("")}>
                    Clear search
                  </Button>
                </>
              ) : catalog.length === 0 ? (
                "No native inventory is available in this context."
              ) : visibleCount === 0 ? (
                "All models are hidden by these rules. The empty allowlist is kept."
              ) : (
                "No models in this view."
              )}
            </div>
          ) : (
            rows.map((model) => {
              const checked = modelVisible(policy, model);
              const excluded = providerDenied(policy, model.provider);
              const favorite = policy.favorites.some((f) => modelKey(f) === modelKey(model));
              const configured =
                configuredDefault !== undefined && modelKey(configuredDefault) === modelKey(model);
              const group =
                view === "favorites" ? favoriteModels : (providerModels.get(model.provider) ?? []);
              const index = (view === "favorites" ? favoriteIndices : modelIndices).get(
                modelKey(model),
              );
              const orderLabel = `${view === "favorites" ? "favorite" : "model"} ${model.name} · ${model.provider ?? model.id}`;
              return (
                <div
                  key={modelKey(model)}
                  role="group"
                  aria-label={`${model.name} · ${model.provider ?? model.id}`}
                  className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2"
                >
                  <Checkbox
                    aria-label={`Show ${model.name} · ${model.provider ?? model.id}`}
                    checked={checked}
                    disabled={disabled || excluded}
                    onCheckedChange={(value) => setPolicy(setModelVisible(policy, model, value))}
                  />
                  <div className="min-w-0 flex-1">
                    <ModelName name={model.name} />
                    <p className="m-0 text-xs text-muted-foreground">
                      <ModelName
                        name={`${model.provider ? model.provider + "/" : ""}${model.id}`}
                      />
                    </p>
                    {configured && (
                      <p className="m-0 text-xs text-muted-foreground">{CONFIGURED_DEFAULT}</p>
                    )}
                    {excluded && (
                      <p className="m-0 text-xs text-muted-foreground">
                        Excluded by provider; show the provider first.
                      </p>
                    )}
                  </div>
                  <OrderButtons
                    label={orderLabel}
                    index={index ?? -1}
                    count={group.length}
                    disabled={orderingDisabled || (view !== "all" && view !== "favorites")}
                    onMove={(direction) => {
                      const field = view === "favorites" ? "favorites" : "modelOrder";
                      setPolicy({
                        ...policy,
                        [field]: moveOrder(policy[field], group, model, direction, modelKey),
                      });
                    }}
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Favorite ${model.name} · ${model.provider ?? model.id}`}
                    aria-pressed={favorite}
                    disabled={disabled}
                    onClick={() => setPolicy(toggleModelFavorite(policy, model))}
                  >
                    {favorite ? "★" : "☆"}
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </>
  );
}

function ProviderRows({
  providers,
  providerModels,
  selectedProvider,
  setProvider,
  policy,
  setPolicy,
  disabled,
  orderingDisabled,
}: PolicyControls & {
  providers: (string | null)[];
  providerModels: Map<string | null, ChatModel[]>;
  selectedProvider: string | undefined;
  setProvider: (value: string | undefined) => void;
  orderingDisabled: boolean;
}) {
  const namedProviders = providers.filter((value): value is string => value !== null);
  return (
    <nav
      aria-label="Model providers"
      className="flex w-52 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-1"
    >
      <Button
        size="sm"
        layout="navigation"
        variant={selectedProvider === undefined ? "secondary" : "ghost"}
        onClick={() => setProvider(undefined)}
      >
        All providers
      </Button>
      {providers.map((p) => {
        const group = providerModels.get(p) ?? [];
        const count = group.filter((m) => modelVisible(policy, m)).length;
        const key = JSON.stringify(p);
        const denied = providerDenied(policy, p);
        const wholeProvider =
          !denied &&
          (policy.mode === "all" ||
            policy.allow.some((rule) => rule.type === "provider" && rule.provider === p));
        return (
          <div key={key} className="flex min-w-0 items-center gap-1">
            {p !== null && (
              <Checkbox
                aria-label={`Show provider ${p} including future models`}
                checked={wholeProvider && count === group.length}
                indeterminate={!denied && (wholeProvider ? count < group.length : count > 0)}
                disabled={disabled}
                onCheckedChange={(value) => setPolicy(setProviderVisible(policy, p, value))}
              />
            )}
            <Button
              size="sm"
              layout="tree"
              variant={selectedProvider === key ? "secondary" : "ghost"}
              onClick={() => setProvider(key)}
            >
              <span className="min-w-0 flex-1">
                <ModelName name={p ?? "Ungrouped"} />
              </span>
              <span className="text-xs">
                {count}/{group.length}
              </span>
            </Button>
            {p !== null && (
              <OrderButtons
                label={`provider ${p}`}
                index={namedProviders.indexOf(p)}
                count={namedProviders.length}
                disabled={orderingDisabled}
                onMove={(direction) =>
                  setPolicy({
                    ...policy,
                    providerOrder: moveOrder(
                      policy.providerOrder,
                      namedProviders,
                      p,
                      direction,
                      (value) => value,
                    ),
                  })
                }
              />
            )}
          </div>
        );
      })}
    </nav>
  );
}
export function MissingRules({
  catalog,
  policy,
  setPolicy,
  busy,
}: {
  catalog: readonly ChatModel[];
  policy: ModelPolicy;
  setPolicy: (next: ModelPolicy) => void;
  busy: boolean;
}) {
  const missing = (["allow", "deny"] as const).flatMap((action) =>
    [...new Map(policy[action].map((rule) => [JSON.stringify(rule), rule])).values()]
      .filter((rule) => !catalog.some((m) => matchesModel(rule, m)))
      .map((rule) => ({ action, rule })),
  );
  return (
    <>
      {missing.length > 0 && (
        <details className="shrink-0 text-xs text-muted-foreground">
          <summary>{missing.length} rules outside this inventory (kept)</summary>
          <div className="max-h-28 overflow-y-auto">
            {missing.map(({ action, rule }) => (
              <div
                key={`${action}:${JSON.stringify(rule)}`}
                className="flex items-center justify-between gap-2"
              >
                <span className="min-w-0 flex-1">
                  <span>{action === "allow" ? "Allow" : "Exclude"} · </span>
                  <ModelName
                    name={
                      rule.type === "provider"
                        ? rule.provider + " (provider)"
                        : (rule.provider ?? "") + "/" + rule.id
                    }
                  />
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    setPolicy({
                      ...policy,
                      [action]: policy[action].filter(
                        (r) => JSON.stringify(r) !== JSON.stringify(rule),
                      ),
                    })
                  }
                >
                  Remove rule
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}
    </>
  );
}
