import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { PairingScreen } from "./pairing-screen.tsx";

function jsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...init?.headers },
    status: init?.status ?? 200,
  });
}

test("submits a pairing code and invokes onPaired on success", async () => {
  const onPaired = vi.fn<() => void>();
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    jsonResponse({ deviceId: "dev-1", serverId: "srv-1" }),
  );

  await render(
    <PairingScreen httpOrigin="https://corral.example" fetchImpl={fetchImpl} onPaired={onPaired} />,
  );

  const connect = page.getByRole("button", { name: "Connect" });
  await expect.element(connect).toBeDisabled();

  const input = page.getByLabelText("Pairing code");
  await userEvent.type(input, "ABCD-1234-EFGH");
  await expect.element(connect).toBeEnabled();
  await userEvent.click(connect);

  await expect.poll(() => onPaired.mock.calls.length).toBe(1);
  expect(fetchImpl).toHaveBeenCalledWith(
    "https://corral.example/auth/pair",
    expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      body: JSON.stringify({ code: "ABCD-1234-EFGH" }),
    }),
  );
});

test("sends the optional device name only when it is not blank", async () => {
  const namedFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ deviceId: "dev-1", serverId: "srv-1" }),
  );
  const named = await render(
    <PairingScreen
      httpOrigin="https://corral.example"
      fetchImpl={namedFetch}
      onPaired={vi.fn<() => void>()}
    />,
  );

  await userEvent.type(page.getByLabelText("Pairing code"), "ABCD-1234-EFGH");
  await page.getByLabelText("Device name").fill("  Work iPhone  ");
  await userEvent.click(page.getByRole("button", { name: "Connect" }));

  await expect.poll(() => namedFetch.mock.calls.length).toBe(1);
  expect(namedFetch).toHaveBeenCalledWith(
    "https://corral.example/auth/pair",
    expect.objectContaining({
      body: JSON.stringify({ code: "ABCD-1234-EFGH", deviceName: "Work iPhone" }),
    }),
  );
  await named.unmount();

  const blankFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ deviceId: "dev-2", serverId: "srv-1" }),
  );
  await render(
    <PairingScreen
      httpOrigin="https://corral.example"
      fetchImpl={blankFetch}
      onPaired={vi.fn<() => void>()}
    />,
  );

  await userEvent.type(page.getByLabelText("Pairing code"), "WXYZ-1111-2222");
  await page.getByLabelText("Device name").fill("   ");
  await expect.element(page.getByRole("button", { name: "Connect" })).toBeEnabled();
  await userEvent.click(page.getByRole("button", { name: "Connect" }));

  await expect.poll(() => blankFetch.mock.calls.length).toBe(1);
  expect(blankFetch).toHaveBeenCalledWith(
    "https://corral.example/auth/pair",
    expect.objectContaining({ body: JSON.stringify({ code: "WXYZ-1111-2222" }) }),
  );
});

test("shows invalid/expired and rate-limit errors from PairingError", async () => {
  let attempt = 0;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    attempt += 1;
    if (attempt === 1) {
      return jsonResponse({ error: "invalid_code" }, { status: 401 });
    }
    return jsonResponse(
      { error: "rate_limited" },
      { status: 429, headers: { "retry-after": "30" } },
    );
  });

  await render(
    <PairingScreen
      httpOrigin="https://corral.example"
      fetchImpl={fetchImpl}
      onPaired={vi.fn<() => void>()}
    />,
  );

  const input = page.getByLabelText("Pairing code");
  await userEvent.type(input, "BAD1-BAD2-BAD3");
  await userEvent.click(page.getByRole("button", { name: "Connect" }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Invalid or expired pairing code.");

  await userEvent.click(page.getByRole("button", { name: "Connect" }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Too many attempts. Try again in 30 s.");
});
