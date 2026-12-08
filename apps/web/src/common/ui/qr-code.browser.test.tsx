import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { QrCode } from "./qr-code.tsx";

test("renders an inline SVG with a 4-module quiet zone and dark modules on white", async () => {
  await render(<QrCode value="https://corral.example/#/pair?code=ABCD-1234-EFGH" size={180} />);

  const svg = page.getByRole("img", { name: "Pairing QR code" });
  await expect.element(svg).toBeVisible();
  const element = svg.element();
  expect(element.getAttribute("width")).toBe("180");
  expect(element.getAttribute("height")).toBe("180");
  expect(element.getAttribute("shape-rendering")).toBe("crispEdges");

  const viewBox = element.getAttribute("viewBox") ?? "";
  const parts = viewBox.split(" ").map(Number);
  expect(parts).toHaveLength(4);
  expect(parts[0]).toBe(0);
  expect(parts[1]).toBe(0);
  expect(parts[2]).toBe(parts[3]);
  // Version >= 1 is at least 21 modules plus 8 modules of quiet zone (4 on each side).
  expect(parts[2]).toBeGreaterThanOrEqual(29);

  const background = element.querySelector("rect");
  expect(background?.getAttribute("fill")).toBe("#ffffff");

  const path = element.querySelector("path");
  expect(path?.getAttribute("fill")).toBe("#000000");
  expect(path?.getAttribute("d")?.length ?? 0).toBeGreaterThan(100);
});
