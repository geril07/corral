import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { useRef, useState, type ComponentProps } from "react";
import { ModelPicker } from "./model-picker.tsx";

test("a refresh preserves the search and highlight; removing the match cannot redirect Enter", async () => {
  const onModel = vi.fn<(key: string) => void>();
  const picker = (ids: string[], checking = false) => (
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      onClose={() => {}}
      onModel={onModel}
      checking={checking}
      models={ids.map((key) => ({ key, name: `Stub ${key}` }))}
    />
  );
  const screen = await render(picker(["a", "b"], true));
  const search = page.getByPlaceholder("Search models…");
  await search.fill("Stub");
  await screen.rerender(picker(["b", "a"]));
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue("Stub");
  await expect
    .element(page.getByRole("option", { name: "Stub a" }))
    .toHaveAttribute("aria-selected", "true");
  await screen.rerender(picker(["b"]));
  await userEvent.keyboard("{Enter}");
  expect(onModel).not.toHaveBeenCalled();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(onModel).toHaveBeenCalledExactlyOnceWith("b");
});

test("number shortcuts do not select models; search and Enter still do", async () => {
  const onModel = vi.fn<(key: string) => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "one", name: "First" },
        { key: "two", name: "Target" },
      ]}
      onModel={onModel}
      onClose={() => {}}
    />,
  );
  const search = page.getByPlaceholder("Search models…");
  await search.fill("Target");
  expect(page.getByText("Ctrl+1").elements()).toHaveLength(0);
  await userEvent.keyboard("{Control>}1{/Control}");
  expect(onModel).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(onModel).toHaveBeenCalledExactlyOnceWith("two");
});

test("the centered modal focuses search and previews without choosing a model", async () => {
  const onModel = vi.fn<(key: string) => void>();
  const onModelLevel = vi.fn<(key: string, level: string) => void>();
  await render(
    <ModelPicker
      title="Choose model"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", provider: "OpenAI", current: true },
        { key: "b", name: "Beta", provider: "OpenAI", levels: ["High"] },
      ]}
      levels={["Low"]}
      onModel={onModel}
      onModelLevel={onModelLevel}
      onClose={() => {}}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Choose model" });
  await expect.element(dialog).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "Search models" })).toHaveFocus();
  const box = dialog.element().getBoundingClientRect();
  expect(Math.abs(box.left + box.width / 2 - window.innerWidth / 2)).toBeLessThan(2);
  expect(box.width).toBeGreaterThan(500);
  await page.getByRole("option", { name: "Beta · OpenAI" }).hover();
  await expect.element(page.getByRole("button", { name: "High" })).toBeVisible();
  expect(onModel).not.toHaveBeenCalled();
  expect(onModelLevel).not.toHaveBeenCalled();
  await userEvent.keyboard("{ArrowUp}{ArrowDown}");
  expect(onModelLevel).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "High" }).click();
  expect(onModelLevel).toHaveBeenCalledExactlyOnceWith("b", "High");
  expect(onModel).not.toHaveBeenCalled();
  expect(page.getByText("OpenAI", { exact: true }).elements()).toHaveLength(1);
});

test("provider headings stick to the scrolling group and follow filtered results", async () => {
  const models = ["Alpha", "Beta"].flatMap((provider) =>
    Array.from({ length: 25 }, (_, index) => ({
      key: `${provider}-${index}`,
      name: `${provider} model ${index}`,
      provider,
    })),
  );
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={models}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  const list = page.getByRole("listbox", { name: "Models" }).element();
  list.scrollTop = 350;
  list.dispatchEvent(new Event("scroll"));
  await vi.waitFor(() => {
    const heading = [...list.querySelectorAll(".model-picker-provider")].find(
      (node) => node.textContent === "Alpha",
    );
    expect(heading).toBeDefined();
    expect(
      Math.abs(heading!.getBoundingClientRect().top - list.getBoundingClientRect().top),
    ).toBeLessThan(2);
  });
  list.scrollTop = 1100;
  list.dispatchEvent(new Event("scroll"));
  await vi.waitFor(() => {
    const heading = [...list.querySelectorAll(".model-picker-provider")].find(
      (node) => node.textContent === "Beta",
    );
    expect(heading).toBeDefined();
    expect(
      Math.abs(heading!.getBoundingClientRect().top - list.getBoundingClientRect().top),
    ).toBeLessThan(2);
  });
  await page.getByRole("combobox", { name: "Search models" }).fill("Beta");
  await expect.element(page.getByText("Beta", { exact: true })).toBeVisible();
  expect(page.getByText("Alpha", { exact: true }).elements()).toHaveLength(0);
});

test("the thinking column keeps its place while the highlighted model changes", async () => {
  const onModel = vi.fn<(key: string) => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", provider: "stub", current: true },
        { key: "b", name: "Beta", provider: "stub", levels: ["high", "max"] },
        { key: "c", name: "Gamma", provider: "stub", levels: ["off", "low"] },
      ]}
      levels={["off", "medium", "high"]}
      level="medium"
      onLevel={() => {}}
      onModelLevel={() => {}}
      onModel={onModel}
      onClose={() => {}}
    />,
  );
  await settledGeometry();
  const column = rectOf(document.querySelector(".model-picker-thinking")!);
  const head = rectOf(document.querySelector(".model-picker-thinking-head")!);
  const levels = rectOf(document.querySelector(".model-picker-levels")!);
  const expectSameFrame = (before: ReturnType<typeof rectOf>, after: ReturnType<typeof rectOf>) => {
    for (const key of ["left", "top", "width", "height"] as const)
      expect(Math.abs(after[key] - before[key])).toBeLessThan(0.5);
  };

  await page.getByRole("option", { name: /Beta/ }).hover();
  await expect.element(page.getByRole("button", { name: "high" })).toBeVisible();
  expectSameFrame(column, rectOf(document.querySelector(".model-picker-thinking")!));
  expectSameFrame(head, rectOf(document.querySelector(".model-picker-thinking-head")!));
  expectSameFrame(levels, rectOf(document.querySelector(".model-picker-levels")!));

  await page.getByRole("option", { name: /Gamma/ }).hover();
  await expect.element(page.getByRole("button", { name: "low" })).toBeVisible();
  expectSameFrame(column, rectOf(document.querySelector(".model-picker-thinking")!));
  expectSameFrame(head, rectOf(document.querySelector(".model-picker-thinking-head")!));
  expectSameFrame(levels, rectOf(document.querySelector(".model-picker-levels")!));
  expect(onModel).not.toHaveBeenCalled();
});

test("the provider heading and the first level start on one line", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", provider: "Alpha", current: true },
        { key: "b", name: "Beta", provider: "Alpha" },
        { key: "c", name: "Gamma", provider: "Beta" },
      ]}
      levels={["off", "low"]}
      level="off"
      onLevel={() => {}}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await settledGeometry();
  // The list and the levels may not share a top inset, but their first lines must: a provider
  // heading is a label, and an uneven inset makes the levels look pushed down.
  expect(
    Math.abs(
      firstLineTop(document.querySelector(".model-picker-provider")!) -
        firstLineTop(document.querySelector(".model-picker-level")!),
    ),
  ).toBeLessThan(2);
  expect(
    Math.abs(
      document.querySelector(".model-picker-list")!.getBoundingClientRect().top -
        document.querySelector(".model-picker-levels")!.getBoundingClientRect().top,
    ),
  ).toBeLessThan(1);
  // The first group gets the same air above it as a later group does after the previous group's
  // last model, so the provider runs scan as one rhythm instead of a tight top and a wide break.
  const headings = [...document.querySelectorAll(".model-picker-provider")];
  const lastAlpha = document.querySelectorAll(".model-picker-option-name")[1]!;
  expect(
    Math.abs(
      firstLineTop(headings[0]!) -
        document.querySelector(".model-picker-list")!.getBoundingClientRect().top -
        (firstLineTop(headings[1]!) - firstLineBottom(lastAlpha)),
    ),
  ).toBeLessThan(2);
});

test("an empty levels column keeps the provider heading's first line", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha", provider: "Alpha", current: true }]}
      levels={[]}
      onLevel={() => {}}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await settledGeometry();
  expect(
    Math.abs(
      firstLineTop(document.querySelector(".model-picker-provider")!) -
        firstLineTop(document.querySelector(".model-picker-levels-empty")!),
    ),
  ).toBeLessThan(2);
});

function firstLineTop(element: Element): number {
  return firstLine(element).top;
}

function firstLineBottom(element: Element): number {
  return firstLine(element).bottom;
}

function firstLine(element: Element): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

test("the arrow marks only a highlighted model that offers levels", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", provider: "stub", current: true },
        { key: "b", name: "Beta", provider: "stub", levels: ["high"] },
        { key: "c", name: "Gamma", provider: "stub" },
      ]}
      levels={["medium"]}
      onLevel={() => {}}
      onModelLevel={() => {}}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await page.getByRole("option", { name: /Beta/ }).hover();
  expect(arrowIn(/Beta/)).not.toBeNull();
  expect(arrowIn(/Alpha/)).toBeNull();
  await page.getByRole("option", { name: /Gamma/ }).hover();
  expect(arrowIn(/Gamma/)).toBeNull();
  expect(arrowIn(/Beta/)).toBeNull();
});

function arrowIn(name: RegExp) {
  return page.getByRole("option", { name }).element().querySelector(".model-picker-arrow");
}

test("duplicate model names show one label each while their ids stay searchable", async () => {
  const name = "A very long model name ".repeat(8).trim();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name, searchText: "model-one", current: true },
        { key: "b", name, searchText: "model-two", levels: ["high"] },
      ]}
      levels={["medium"]}
      level="medium"
      onLevel={() => {}}
      onModelLevel={() => {}}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await settledGeometry();
  const rows = page.getByRole("option").elements();
  expect(rows).toHaveLength(2);
  // The ID is identity, not a second visible label, even when two display names are equal.
  expect(rows[0]!.textContent).not.toContain("model-one");
  expect(rows[1]!.textContent).not.toContain("model-two");
  expect(rows[0]!.getAttribute("aria-label")).not.toContain("model-one");
  expect(rows[1]!.getAttribute("aria-label")).not.toContain("model-two");
  const labels = rows.map((row) => row.querySelector<HTMLElement>(".model-picker-option-name")!);
  expect(
    Math.abs(labels[0]!.getBoundingClientRect().left - labels[1]!.getBoundingClientRect().left),
  ).toBeLessThan(1);
  const before = labels[1]!.getBoundingClientRect();
  await page.getByRole("option").nth(1).hover();
  const after = labels[1]!.getBoundingClientRect();
  expect(Math.abs(before.width - after.width)).toBeLessThan(1);
  expect(labels[0]!.getAttribute("title")).toBeNull();
  await page.getByText(name, { exact: true }).first().hover();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent(name);
  const search = page.getByRole("combobox", { name: "Search models" });
  await search.fill("model-two");
  await expect.element(page.getByRole("option")).toBeVisible();
  expect(page.getByRole("option").elements()).toHaveLength(1);
});

test("the configured default is a marked row in the model column", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", provider: "stub", default: true },
        { key: "b", name: "Beta", provider: "stub" },
      ]}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await expect
    .element(page.getByRole("option", { name: "Alpha · stub · Default" }))
    .toMatchTextContent("Default");
  await expect.element(page.getByRole("option", { name: "Beta · stub" })).toBeVisible();
  expect(page.getByText("Default", { exact: true }).elements()).toHaveLength(1);
});

test("current model uses onLevel and another candidate stays disabled without atomic callback", async () => {
  const onLevel = vi.fn<(level: string) => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", current: true },
        { key: "b", name: "Beta", levels: ["High"] },
      ]}
      levels={["Low"]}
      onLevel={onLevel}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Low" }).click();
  expect(onLevel).toHaveBeenCalledExactlyOnceWith("Low");
  await page.getByRole("option", { name: "Beta" }).hover();
  await expect.element(page.getByRole("button", { name: "High" })).toBeDisabled();
  expect(onLevel).toHaveBeenCalledTimes(1);
});

test("filtering previews the visible candidate instead of the hidden current model", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", current: true },
        { key: "b", name: "Beta", levels: ["high"] },
      ]}
      levels={["low"]}
      onLevel={() => {}}
      onModelLevel={() => {}}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  const search = page.getByRole("combobox", { name: "Search models" });
  await search.fill("Beta");
  await expect.element(page.getByRole("button", { name: "high" })).toBeVisible();
  expect(page.getByRole("button", { name: "low" }).elements()).toHaveLength(0);
  await search.fill("nothing");
  expect(page.getByRole("button", { name: "high" }).elements()).toHaveLength(0);
});

test("a failed model load has its own sentence and Retry, not loading, empty or filtered", async () => {
  const onRetryStatus = vi.fn<() => void>();
  const onModel = vi.fn<(key: string) => void>();
  const models = [{ key: "a", name: "Alpha" }];
  const picker = (props: Partial<ComponentProps<typeof ModelPicker>> = {}) => (
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={models}
      onModel={onModel}
      onRetryStatus={onRetryStatus}
      onClose={() => {}}
      {...props}
    />
  );
  const screen = await render(
    picker({ loading: true, modelStatus: "Could not load models.", models: [] }),
  );
  await expect.element(page.getByText("Loading models…")).toBeVisible();
  expect(page.getByRole("button", { name: "Retry", exact: true }).elements()).toHaveLength(0);

  await screen.rerender(picker({ modelStatus: "Could not load models." }));
  await expect.element(page.getByText("Could not load models.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect.element(retry).toBeVisible();
  retry.element().focus();
  await userEvent.keyboard("{Enter}");
  expect(onRetryStatus).toHaveBeenCalledTimes(1);
  expect(onModel).not.toHaveBeenCalled();
  await expect.element(page.getByRole("dialog", { name: "Models" })).toBeVisible();

  // An empty result is not a failure and has no Retry; a search miss says which it is.
  await screen.rerender(picker({ models: [] }));
  await expect.element(page.getByText("No models found.")).toBeVisible();
  expect(page.getByRole("button", { name: "Retry", exact: true }).elements()).toHaveLength(0);
  await screen.rerender(picker());
  await page.getByRole("combobox", { name: "Search models" }).fill("nothing");
  await expect.element(page.getByText("No models match your search.")).toBeVisible();
  expect(page.getByText("No models found.").elements()).toHaveLength(0);
});

test("a retry beside the live catalog failure reloads models, not another status", async () => {
  const onRetryStatus = vi.fn<() => void>();
  const onRetryModels = vi.fn<() => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha" }]}
      onModel={() => {}}
      modelStatus="Could not load the model list."
      onRetryStatus={onRetryStatus}
      onRetryModels={onRetryModels}
      onClose={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  expect(onRetryModels).toHaveBeenCalledTimes(1);
  expect(onRetryStatus).not.toHaveBeenCalled();
});

test("moving diagonally towards levels does not preview the adjacent model", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[
        { key: "a", name: "Alpha", current: true },
        { key: "b", name: "Beta", levels: ["high", "max"] },
        { key: "c", name: "Gamma", levels: ["low"] },
      ]}
      levels={["medium"]}
      onLevel={() => {}}
      onModelLevel={() => {}}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  const beta = page.getByRole("option", { name: "Beta" });
  const gamma = page.getByRole("option", { name: "Gamma" });
  await beta.hover();
  const first = beta.element().getBoundingClientRect();
  const next = gamma.element().getBoundingClientRect();
  beta.element().dispatchEvent(
    new MouseEvent("mousemove", {
      bubbles: true,
      clientX: first.left + 80,
      clientY: first.top + first.height / 2,
      movementX: 1,
    }),
  );
  gamma.element().dispatchEvent(
    new MouseEvent("mousemove", {
      bubbles: true,
      clientX: next.right - 4,
      clientY: next.top + next.height / 2,
      movementX: 20,
    }),
  );
  await expect.element(beta).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("button", { name: "high" })).toBeVisible();
  gamma.element().dispatchEvent(
    new MouseEvent("mousemove", {
      bubbles: true,
      clientX: next.left + 30,
      clientY: next.top + next.height / 2,
      movementX: 0,
    }),
  );
  await expect.element(gamma).toHaveAttribute("aria-selected", "true");
});

test("choosing a reasoning level keeps the picker open and focuses the chosen level", async () => {
  const onLevel = vi.fn<(level: string) => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha", current: true }]}
      levels={["off", "medium", "high"]}
      level="medium"
      onLevel={onLevel}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await page.getByRole("button", { name: "high", exact: true }).click();
  expect(onLevel).toHaveBeenCalledExactlyOnceWith("high");
  await expect.element(page.getByRole("dialog", { name: "Models" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "high", exact: true })).toHaveFocus();
});

test("virtual model and instance lists navigate beyond mounted rows", async () => {
  const onModel = vi.fn<(key: string) => void>();
  const instances = Array.from({ length: 500 }, (_, i) => ({
    key: String(i),
    kind: "pi" as const,
    name: `Instance ${i}`,
  }));
  const models = Array.from({ length: 500 }, (_, i) => ({
    key: String(i),
    name: `Model ${i}`,
    provider: "Provider",
  }));
  function Fixture() {
    const [instance, setInstance] = useState("0");
    return (
      <ModelPicker
        title="Models"
        instances={instances}
        instance={instance}
        onInstance={setInstance}
        models={models}
        onModel={onModel}
        onClose={() => {}}
      />
    );
  }
  await render(<Fixture />);
  expect(page.getByRole("option").elements().length).toBeLessThan(100);
  const search = page.getByRole("combobox", { name: "Search models" });
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(page.getByRole("option", { name: "Model 499 · Provider" })).toBeVisible();
  const modelId = search.element().getAttribute("aria-activedescendant");
  expect(document.getElementById(modelId ?? "")?.getAttribute("role")).toBe("option");
  const modelList = page.getByRole("listbox", { name: "Models" }).element();
  modelList.scrollTop = 0;
  modelList.dispatchEvent(new Event("scroll"));
  await expect.element(page.getByRole("option", { name: "Model 0 · Provider" })).toBeVisible();
  expect(document.getElementById(modelId ?? "")?.getAttribute("role")).toBe("option");
  await search.fill("Model 499");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(onModel).toHaveBeenCalledWith("499");
  await search.fill("");
  const rail = page.getByRole("radiogroup", { name: "Instances" });
  const first = page.getByRole("radio", { name: "Instance 0" });
  await expect.element(first).toBeChecked();
  first.element().focus();
  await userEvent.keyboard("{ArrowUp}");
  const last = page.getByRole("radio", { name: "Instance 499" });
  await expect.element(last).toBeVisible();
  await expect.element(last).toHaveAttribute("aria-checked", "true");
  // The keyboard follows the selection, so Space acts on the instance just chosen, not the old one.
  await expect.element(last).toHaveFocus();
  await userEvent.keyboard("Space");
  await expect.element(last).toHaveAttribute("aria-checked", "true");
  const scroller = rail.element().querySelector<HTMLElement>(".model-picker-rail-list");
  if (!scroller) throw new Error("Instance scroller missing");
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event("scroll"));
  await expect.element(page.getByRole("radio", { name: "Instance 0" })).toBeVisible();
  await expect.element(last).toHaveAttribute("aria-checked", "true");
  // The selected instance is always rendered, so scrolling away cannot drop its focus.
  await expect.element(last).toHaveFocus();
});

function FocusFixture() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={anchor} onClick={() => setOpen(true)}>
        Open picker
      </button>
      {open && (
        <ModelPicker
          title="Models"
          anchor={anchor}
          restoreFocus="anchor"
          instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
          instance="pi"
          onInstance={() => {}}
          models={[]}
          onModel={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

test("Escape closes the modal and restores its anchor", async () => {
  await render(<FocusFixture />);
  await page.getByRole("button", { name: "Open picker" }).click();
  await expect.element(page.getByRole("combobox", { name: "Search models" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "Open picker" })).toHaveFocus();
});

function GeometryFixture({
  busy = false,
  levelsPending = false,
  loading = false,
  error,
}: {
  busy?: boolean;
  levelsPending?: boolean;
  loading?: boolean;
  error?: string;
}) {
  const [instance, setInstance] = useState("one");
  const [level, setLevel] = useState("medium");
  const models =
    instance === "one"
      ? [
          { key: "alpha", name: "Alpha", provider: "stub", current: true },
          { key: "beta", name: "Beta", provider: "stub" },
        ]
      : [
          { key: "gamma", name: "Gamma", provider: "stub", current: true },
          { key: "delta", name: "Delta", provider: "stub" },
        ];
  return (
    <ModelPicker
      title="Models"
      instances={[
        { key: "one", kind: "pi", name: "Pi one" },
        { key: "two", kind: "claude", name: "Claude two" },
      ]}
      instance={instance}
      onInstance={setInstance}
      models={models}
      onModel={() => {}}
      levels={["off", "medium", "high"]}
      level={level}
      onLevel={setLevel}
      levelsPending={levelsPending}
      loading={loading}
      busy={busy}
      error={error}
      onClose={() => {}}
    />
  );
}

function rectOf(element: Element) {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function geometry() {
  return {
    dialog: rectOf(page.getByRole("dialog", { name: "Models" }).element()),
    rail: rectOf(document.querySelector(".model-picker-rail")!),
    models: rectOf(document.querySelector(".model-picker-models")!),
    thinking: rectOf(document.querySelector(".model-picker-thinking")!),
  };
}

function expectSameGeometry(
  before: ReturnType<typeof geometry>,
  after: ReturnType<typeof geometry>,
) {
  for (const region of ["dialog", "rail", "models", "thinking"] as const) {
    expect(
      Math.abs(after[region].width - before[region].width),
      `${region}.width ${before[region].width} -> ${after[region].width}`,
    ).toBeLessThan(1);
    expect(Math.abs(after[region].height - before[region].height), `${region}.height`).toBeLessThan(
      1,
    );
    expect(Math.abs(after[region].left - before[region].left), `${region}.left`).toBeLessThan(1);
    expect(Math.abs(after[region].top - before[region].top), `${region}.top`).toBeLessThan(1);
  }
}

async function settledGeometry() {
  const dialog = page.getByRole("dialog", { name: "Models" }).element();
  await Promise.all(
    dialog
      .getAnimations({ subtree: true })
      .map((animation) => animation.finished.catch(() => undefined)),
  );
  return geometry();
}

test("the dialog and each column keep their geometry across typing, switches and loading", async () => {
  const screen = await render(<GeometryFixture />);
  const baseline = await settledGeometry();
  const search = page.getByRole("combobox", { name: "Search models" });

  await search.fill("Beta");
  expectSameGeometry(baseline, await settledGeometry());
  await search.fill("no such model");
  expectSameGeometry(baseline, await settledGeometry());
  await search.fill("");
  expectSameGeometry(baseline, await settledGeometry());

  await page.getByRole("radio", { name: "Claude two" }).click();
  expectSameGeometry(baseline, await settledGeometry());

  await page.getByRole("option", { name: /Gamma/ }).click();
  expectSameGeometry(baseline, await settledGeometry());

  await page.getByRole("button", { name: "high", exact: true }).click();
  expectSameGeometry(baseline, await settledGeometry());
  await expect.element(page.getByRole("button", { name: "high", exact: true })).toHaveFocus();

  await screen.rerender(<GeometryFixture busy />);
  expectSameGeometry(baseline, await settledGeometry());

  await screen.rerender(<GeometryFixture busy levelsPending />);
  expectSameGeometry(baseline, await settledGeometry());

  await screen.rerender(<GeometryFixture loading />);
  expectSameGeometry(baseline, await settledGeometry());
});

test("an error is visible without moving the picker", async () => {
  const screen = await render(<GeometryFixture />);
  const baseline = await settledGeometry();

  await screen.rerender(<GeometryFixture error="The server refused this model." />);
  const failed = await settledGeometry();
  expectSameGeometry(baseline, failed);
  await expect.element(page.getByRole("alert")).toHaveTextContent("The server refused this model.");

  await screen.rerender(<GeometryFixture />);
  expectSameGeometry(baseline, await settledGeometry());
});

test("unknown levels show skeleton rows and aria-busy, never the previous levels", async () => {
  await render(<GeometryFixture levelsPending />);
  const thinking = page.getByRole("group", { name: "Thinking levels" });
  await expect.element(thinking).toHaveAttribute("aria-busy", "true");
  expect(thinking.element().querySelectorAll(".model-picker-level-skeleton")).toHaveLength(3);
  await expect
    .element(page.getByRole("button", { name: "medium", exact: true }))
    .not.toBeInTheDocument();
  expect(page.getByRole("dialog", { name: "Models" }).element().querySelectorAll("p")).toHaveLength(
    0,
  );
});

test("loading, empty and unsupported states are distinguishable", async () => {
  const screen = await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[]}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Models" });
  await expect.element(page.getByText("No models found.")).toBeVisible();
  expect(document.querySelector(".model-picker-levels-empty")).not.toBeNull();
  await page.getByRole("combobox", { name: "Search models" }).fill("nothing");
  await expect.element(page.getByText("No models match your search.")).toBeVisible();

  await screen.rerender(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[]}
      onModel={() => {}}
      loading
      onClose={() => {}}
    />,
  );
  await expect.element(page.getByText("Loading models…")).toBeVisible();
  expect(document.querySelector(".model-picker-body")?.getAttribute("aria-busy")).toBe("true");

  await screen.rerender(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha" }]}
      onModel={() => {}}
      busy
      onClose={() => {}}
    />,
  );
  expect(dialog.element().querySelectorAll("p")).toHaveLength(0);
  expect(document.querySelector(".model-picker-body")?.getAttribute("aria-busy")).toBe("true");
});

test("the three columns remain within supported viewports, including enlarged text", async () => {
  const original = { width: window.innerWidth, height: window.innerHeight };
  const fontSize = document.documentElement.style.fontSize;
  try {
    await render(
      <ModelPicker
        title="Models"
        instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
        instance="pi"
        onInstance={() => {}}
        models={[{ key: "a", name: "Useful model name", current: true }]}
        levels={["High"]}
        onLevel={() => {}}
        onModel={() => {}}
        onClose={() => {}}
      />,
    );
    await assertPickerViewport(1024, 640);
    await assertPickerViewport(1920, 1080);
    document.documentElement.style.fontSize = "125%";
    await assertPickerViewport(1024, 640);
    expect(page.getByRole("dialog", { name: "Models" }).elements()).toHaveLength(1);
  } finally {
    document.documentElement.style.fontSize = fontSize;
    await page.viewport(original.width, original.height);
  }
});

async function assertPickerViewport(width: number, height: number) {
  await page.viewport(width, height);
  await vi.waitFor(() => {
    const box = page.getByRole("dialog", { name: "Models" }).element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(width);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(height);
  });
  const dialog = page.getByRole("dialog", { name: "Models" }).element().getBoundingClientRect();
  for (const element of [
    page.getByRole("radiogroup", { name: "Instances" }),
    page.getByRole("combobox", { name: "Search models" }),
    page.getByRole("button", { name: "High" }),
  ]) {
    const box = element.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(dialog.left - 1);
    expect(box.right).toBeLessThanOrEqual(dialog.right + 1);
    expect(box.width).toBeGreaterThan(25);
  }
  expect(dialog.left).toBeGreaterThanOrEqual(0);
  expect(dialog.right).toBeLessThanOrEqual(width);
}

test("composition Enter does not choose a model", async () => {
  const onModel = vi.fn<(key: string) => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha" }]}
      onModel={onModel}
      onClose={() => {}}
    />,
  );
  const search = page.getByRole("combobox", { name: "Search models" });
  await expect.element(search).toHaveFocus();
  search.element().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  search.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await userEvent.keyboard("{Enter}");
  expect(onModel).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(onModel).toHaveBeenCalledExactlyOnceWith("a");
});

test("busy picker does not apply choices or close", async () => {
  const onModel = vi.fn<(key: string) => void>();
  const onLevel = vi.fn<(level: string) => void>();
  const onClose = vi.fn<() => void>();
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha", current: true }]}
      onModel={onModel}
      levels={["High"]}
      onLevel={onLevel}
      busy
      onClose={onClose}
    />,
  );
  await userEvent.keyboard("{Control>}1{/Control}{Enter}{Escape}");
  expect(onModel).not.toHaveBeenCalled();
  expect(onLevel).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await expect.element(page.getByRole("button", { name: "High" })).toBeDisabled();
  await expect.element(page.getByRole("dialog", { name: "Models" })).toBeVisible();
});

test("the instance rail names an instance on focus as well as hover", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[
        { key: "native:pi", kind: "pi", name: "pi" },
        { key: "native:claude", kind: "claude", name: "claude" },
      ]}
      instance="native:pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha", current: true }]}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  const rail = page.getByRole("radiogroup", { name: "Instances" });
  rail.element().focus();
  await userEvent.keyboard("{Tab}");
  const checked = page.getByRole("radio", { name: "pi" });
  await expect.element(checked).toHaveFocus();
  // The name is a hint, so the focused instance explains itself without a pointer.
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("pi");
  expect(checked.element().getAttribute("title")).toBeNull();
});

test("a favorite row keeps its star and instance identity in the scoped list", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[
        { key: "native:pi", kind: "pi", name: "pi" },
        { key: "profile:gateway:3", kind: "claude", name: "Gateway", badge: "GA" },
      ]}
      instance="profile:gateway:3"
      onInstance={() => {}}
      models={[
        { key: "one", name: "Stub One", provider: "stub", current: true, favorite: true },
        { key: "two", name: "Stub Two", provider: "stub" },
      ]}
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  await expect
    .element(page.getByRole("option", { name: "Stub One · stub · Favorite" }))
    .toMatchTextContent("★");
  await expect.element(page.getByRole("radio", { name: "Gateway" })).toBeChecked();
  await expect.element(page.getByRole("radio", { name: "pi" })).not.toBeChecked();
  await expect.element(page.getByText("stub", { exact: true })).toHaveLength(1);
});

test("favorites from two providers head their own runs without sharing a row key", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await render(
      <ModelPicker
        title="Models"
        instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
        instance="pi"
        onInstance={() => {}}
        // Favorites are ordered ahead of the provider groups, so each provider heads two runs.
        models={[
          { key: "alpha-favorite", name: "Alpha favorite", provider: "Alpha", favorite: true },
          { key: "bravo-favorite", name: "Bravo favorite", provider: "Bravo", favorite: true },
          { key: "alpha", name: "Alpha one", provider: "Alpha" },
          { key: "bravo", name: "Bravo one", provider: "Bravo" },
        ]}
        onModel={() => {}}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByRole("option", { name: /Alpha one/ })).toBeVisible();
    expect(page.getByText("Alpha", { exact: true }).elements()).toHaveLength(2);
    expect(page.getByText("Bravo", { exact: true }).elements()).toHaveLength(2);
    // The virtual list refuses a repeated key: it would make rows go missing or jump.
    expect(
      errors.mock.calls.filter(([message]) => String(message).includes("overlapping key")),
    ).toHaveLength(0);
  } finally {
    errors.mockRestore();
  }
});

test("the bottom status strip spans the model column at compact width and larger text", async () => {
  const original = { width: window.innerWidth, height: window.innerHeight };
  const fontSize = document.documentElement.style.fontSize;
  try {
    await page.viewport(1024, 640);
    document.documentElement.style.fontSize = "125%";
    await render(
      <ModelPicker
        title="Models"
        instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
        instance="pi"
        onInstance={() => {}}
        models={[{ key: "a", name: "Alpha", provider: "stub", current: true }]}
        onModel={() => {}}
        modelStatus="Could not load the rest of the catalog."
        onRetryStatus={() => {}}
        onClose={() => {}}
      />,
    );
    await settledGeometry();
    const region = document.querySelector<HTMLElement>(".model-picker-models")!;
    const status = document.querySelector<HTMLElement>(".model-picker-list-status[data-error]")!;
    expect(status).not.toBeNull();
    const regionBox = region.getBoundingClientRect();
    const statusBox = status.getBoundingClientRect();
    expect(Math.abs(statusBox.left - regionBox.left)).toBeLessThan(1.5);
    expect(Math.abs(statusBox.right - regionBox.right)).toBeLessThan(1.5);
  } finally {
    document.documentElement.style.fontSize = fontSize;
    await page.viewport(original.width, original.height);
  }
});

test("the pending option carries aria-busy while the level column stays busy", async () => {
  await render(
    <ModelPicker
      title="Models"
      instances={[{ key: "pi", kind: "pi", name: "Pi" }]}
      instance="pi"
      onInstance={() => {}}
      models={[{ key: "a", name: "Alpha", current: true }]}
      levels={["low", "high"]}
      level="low"
      onLevel={() => {}}
      pendingLevel="high"
      onModel={() => {}}
      onClose={() => {}}
    />,
  );
  const high = page.getByRole("button", { name: "high", exact: true });
  await expect.element(high).toHaveAttribute("aria-busy", "true");
  expect(high.element().dataset["pending"]).toBe("true");
  await expect
    .element(page.getByRole("group", { name: "Thinking levels" }))
    .toHaveAttribute("aria-busy", "true");
  await expect
    .element(page.getByRole("button", { name: "low", exact: true }))
    .not.toHaveAttribute("aria-busy", "true");
});
