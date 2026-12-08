import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { migrate, MIGRATIONS } from "../storage/database.ts";
import {
  DuplicatePublicDomainError,
  InvalidPublicDomainError,
  MAX_SAVED_DOMAINS,
  normalizePublicDomain,
  PublicDomainLimitError,
  PublicDomainStore,
} from "./public-domains.ts";

function store(now: () => number = () => 1_000): {
  db: DatabaseSync;
  domains: PublicDomainStore;
} {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS);
  return { db, domains: new PublicDomainStore(db, now) };
}

test("normalizePublicDomain accepts a bare host and normalizes it to an HTTPS origin", () => {
  expect(normalizePublicDomain("  Corral.Example.com  ").origin).toBe("https://corral.example.com");
  expect(normalizePublicDomain("corral.example.com:8443").origin).toBe(
    "https://corral.example.com:8443",
  );
  expect(normalizePublicDomain("https://corral.example.com/").origin).toBe(
    "https://corral.example.com",
  );
});

test("normalizePublicDomain refuses every shape that is not a plain HTTPS origin", () => {
  for (const raw of [
    "",
    "   ",
    "http://corral.example.com",
    "corral.example.com/path",
    "corral.example.com?token=1",
    "corral.example.com#fragment",
    "https://user:secret@corral.example.com",
    "https://*.corral.example.com",
    "https://corr_al.example.com",
    "https://corral..example.com",
  ]) {
    expect(() => normalizePublicDomain(raw)).toThrow(InvalidPublicDomainError);
  }
});

test("normalizePublicDomain refuses loopback, unspecified, link-local hosts and port 0", () => {
  for (const raw of [
    "localhost",
    "127.0.0.1",
    "127.1.2.3",
    "[::1]",
    "::1",
    "0.0.0.0",
    "[::]",
    "169.254.1.1",
    "fe80::1",
    "[fe80::1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:0.0.0.0]",
    "[::ffff:169.254.1.1]",
    "corral.example:0",
  ]) {
    expect(() => normalizePublicDomain(raw)).toThrow(InvalidPublicDomainError);
  }
  expect(normalizePublicDomain("corral.example:443").origin).toBe("https://corral.example");
});

test("normalizePublicDomain enforces the RFC 1035 hostname cap", () => {
  const atLimit = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
  expect(atLimit).toHaveLength(253);
  expect(normalizePublicDomain(atLimit).hostname).toBe(atLimit);

  const tooLong = `${atLimit}x`;
  expect(tooLong).toHaveLength(254);
  expect(() => normalizePublicDomain(tooLong)).toThrow(InvalidPublicDomainError);
});

test("a 253-character host can be saved and removed again", () => {
  const { db, domains } = store();
  const longHost = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
  const { origin } = domains.add(longHost);

  expect(origin).toBe(`https://${longHost}`);
  expect(domains.listSaved()).toEqual([{ origin, createdAt: 1_000 }]);
  expect(domains.remove(origin)).toBe(true);
  expect(domains.listSaved()).toEqual([]);
  db.close();
});

test("add persists the origin and listSaved keeps oldest-first order", () => {
  let now = 100;
  const { db, domains } = store(() => now);
  expect(domains.add("Corral.Example.com")).toEqual({
    origin: "https://corral.example.com",
    createdAt: 100,
  });
  now = 200;
  expect(domains.add("second.example:8443")).toEqual({
    origin: "https://second.example:8443",
    createdAt: 200,
  });

  expect(domains.listSaved()).toEqual([
    { origin: "https://corral.example.com", createdAt: 100 },
    { origin: "https://second.example:8443", createdAt: 200 },
  ]);

  // A second store over the same database is the server restarting.
  expect(new PublicDomainStore(db).listSaved()).toEqual(domains.listSaved());
  db.close();
});

test("add refuses an already saved origin and the CLI-configured one", () => {
  const { db, domains } = store();
  domains.add("corral.example.com");

  expect(() => domains.add("https://CORRAL.example.com")).toThrow(DuplicatePublicDomainError);
  expect(() => domains.add("corral.example.com/path")).toThrow(InvalidPublicDomainError);
  expect(() => domains.add("cli.example.com", new URL("https://cli.example.com"))).toThrow(
    DuplicatePublicDomainError,
  );
  db.close();
});

test("add enforces the saved-domain cap", () => {
  const { db, domains } = store();
  for (let index = 0; index < MAX_SAVED_DOMAINS; index++) domains.add(`d${index}.example`);

  expect(() => domains.add("one-too-many.example")).toThrow(PublicDomainLimitError);
  expect(domains.listSaved()).toHaveLength(MAX_SAVED_DOMAINS);
  db.close();
});

test("remove matches the normalized origin and reports whether a row went away", () => {
  const { db, domains } = store();
  domains.add("corral.example.com");

  expect(domains.remove("https://CORRAL.example.com")).toBe(true);
  expect(domains.remove("corral.example.com")).toBe(false);
  expect(() => domains.remove("http://corral.example.com")).toThrow(InvalidPublicDomainError);
  expect(domains.listSaved()).toEqual([]);
  db.close();
});

test("listAll puts the CLI origin first, then saved origins, and never repeats it", () => {
  const { db, domains } = store();
  domains.add("second.example");
  domains.add("third.example");
  const cli = new URL("https://cli.example");
  // A row equal to the CLI origin cannot be added, but a database from another build can hold one.
  db.prepare("INSERT INTO public_domains (origin, created_at) VALUES (?, ?)").run(
    "https://cli.example",
    1,
  );

  expect(domains.listAll(cli)).toEqual([
    { origin: "https://cli.example", source: "cli", createdAt: null },
    { origin: "https://second.example", source: "saved", createdAt: 1_000 },
    { origin: "https://third.example", source: "saved", createdAt: 1_000 },
  ]);
  expect(domains.allUrls(cli).map((url) => url.origin)).toEqual([
    "https://cli.example",
    "https://second.example",
    "https://third.example",
  ]);
  db.close();
});
