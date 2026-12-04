import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSitemap,
  crawl,
  publicAddress,
  normalizeUrl,
  domainOf,
} from "../server/crawler.mjs";
import { openStore, beijingDay, nextCheck } from "../server/store.mjs";

test("XML namespace, entities and index recursion / deduplication", async () => {
  const xml =
    '<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:url><sm:loc>https://example.com/?a=1&amp;b=2</sm:loc><sm:lastmod>2026-12-04</sm:lastmod></sm:url></sm:urlset>';
  assert.equal(parseSitemap(xml).urls[0].url, "https://example.com/?a=1&b=2");
  const root =
    "<sitemapindex><sitemap><loc>https://example.com/child.xml</loc></sitemap><sitemap><loc>https://example.com/root.xml</loc></sitemap></sitemapindex>";
  const result = await crawl("https://example.com/root.xml", async (u) =>
    u.endsWith("root.xml") ? root : xml,
  );
  assert.equal(result.length, 1);
  assert.throws(() => parseSitemap("<html><body>No sitemap</body></html>"));
  assert.throws(() => parseSitemap("<urlset><url/></urlset>"));
  assert.equal(parseSitemap("<urlset/>").urls.length, 0);
  assert.throws(() => parseSitemap("<!DOCTYPE x><urlset/>"));
});
test("failed child map rejects the entire crawl", async () => {
  await assert.rejects(
    crawl("https://example.com/root.xml", async (u) => {
      if (u.endsWith("child.xml")) throw Error("failure");
      return "<sitemapindex><sitemap><loc>https://example.com/child.xml</loc></sitemap></sitemapindex>";
    }),
    /failure/,
  );
});
test("URL validation and private network protection", () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.3",
    "169.254.169.254",
    "172.20.0.1",
    "192.168.0.1",
    "100.64.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "fc00::1",
    "2001:db8::1",
  ])
    assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress("8.8.8.8"), true);
  assert.equal(publicAddress("2606:4700:4700::1111"), true);
  assert.throws(() => normalizeUrl("file:///secret"));
  assert.throws(() => normalizeUrl("https://user:pass@example.com"));
  assert.equal(domainOf("https://www.example.co.uk/path"), "example.co.uk");
});
test("Beijing scheduling boundaries are independent of host timezone", () => {
  assert.equal(beijingDay(new Date("2026-12-03T16:01:00Z")), "2026-12-04");
  assert.equal(
    nextCheck(new Date("2026-12-03T23:59:59Z")),
    "2026-12-04T00:00:00.000Z",
  );
  assert.equal(
    nextCheck(new Date("2026-12-04T00:00:00Z")),
    "2026-12-05T00:00:00.000Z",
  );
});
test("baseline, new links, global domain deduplication, removals and failures", () => {
  const s = openStore(":memory:");
  const id = s.add("Test", "https://example.com/map.xml");
  const run = (items) => {
    const source = s.source(id);
    return s.commit(
      source,
      items.map((url) => ({ url, lastmod: null })),
      s.start(source, "manual"),
      "manual",
    );
  };
  assert.equal(run(["https://example.com/a"]).baseline, true);
  assert.equal(
    run([
      "https://example.com/a",
      "https://example.com/b",
      "https://new.example.org/",
    ]).added,
    2,
  );
  assert.equal(
    s.db.prepare("SELECT count(*) AS n FROM links WHERE is_new_domain=1").get()
      .n,
    1,
  );
  assert.equal(run([]).added, 0);
  assert.equal(run(["https://example.com/a"]).added, 0);
  const before = s.db.prepare("SELECT count(*) AS n FROM links").get().n;
  const source = s.source(id);
  s.fail(source, s.start(source, "auto"), "timeout");
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM links").get().n, before);
  assert.equal(s.source(id).last_error, "timeout");
  assert.equal(run(["https://example.net/"]).newDomains, 1);
  assert.equal(s.source(id).last_error, null);
  const id2 = s.add("Other", "https://another.org/sitemap.xml"),
    source2 = s.source(id2);
  s.commit(
    source2,
    [{ url: "https://example.net/", lastmod: null }],
    s.start(source2, "auto"),
    "auto",
  );
  assert.equal(s.source(id2).last_auto_day, beijingDay());
  s.db.close();
});
