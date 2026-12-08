import { expect, test } from "vite-plus/test";
import { parsePublicUrl } from "./public-url.ts";

test("a bare https origin is accepted, with or without a trailing slash", () => {
  expect(parsePublicUrl("https://corral.example").origin).toBe("https://corral.example");
  expect(parsePublicUrl("https://corral.example/").href).toBe("https://corral.example/");
  expect(parsePublicUrl("https://corral.example:8443").host).toBe("corral.example:8443");
});

test.each([
  ["http://corral.example", /protocol must be https/],
  ["https://", /absolute https URL/],
  ["https://user:secret@corral.example", /credentials/],
  ["https://corral.example/remote", /path/],
  ["https://corral.example/?token=x", /query/],
  ["https://corral.example/#fragment", /fragment/],
])("a public URL that is not an origin is refused: %s", (raw, message) => {
  expect(() => parsePublicUrl(raw)).toThrow(message);
});
