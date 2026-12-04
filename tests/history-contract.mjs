import assert from "node:assert/strict";
import { beijingDay } from "../server/time.mjs";

export async function checkHistory(store, save) {
  const source = await store.add("Source A", "https://a.example/sitemap.xml");
  const other = await store.add("Source B", "https://b.example/sitemap.xml");
  const baseline = Array.from({ length: 1105 }, (_, i) => ({
    url: `https://a.example/page-${String(i).padStart(4, "0")}`,
    lastmod: i % 2 ? null : "2020-01-02",
  }));
  baseline.push({
    url: "https://a.example/literal%_match",
    lastmod: "2020-01-03T23:30:00-08:00",
  });
  await save(source, baseline);
  await save(other, [{ url: "https://b.example/one", lastmod: "2022-01-01" }]);
  const all = await store.history(new URLSearchParams());
  assert.equal(all.total, 1107);
  assert.equal(all.links.length, 100);
  assert.equal(all.links.filter((l) => l.baseline).length, 100);
  const params = new URLSearchParams({ source, pageSize: "500" });
  const exported = [];
  for (let page = 1; page <= 3; page++) {
    params.set("page", String(page));
    const batch = await store.history(params);
    assert.equal(batch.total, 1106);
    exported.push(...batch.links);
  }
  assert.equal(exported.length, 1106);
  assert.equal(new Set(exported.map((l) => l.url)).size, 1106);
  const byLastmod = await store.history(
    new URLSearchParams({ source, dateField: "lastmod", day: "2020-01-02" }),
  );
  assert.equal(byLastmod.total, 553);
  assert.ok(byLastmod.links.every((l) => l.lastmod === "2020-01-02"));
  assert.equal(
    (
      await store.history(
        new URLSearchParams({ dateField: "lastmod", day: "2020-01-03" }),
      )
    ).total,
    1,
  );
  assert.equal(
    (
      await store.history(
        new URLSearchParams({ dateField: "first_seen", day: beijingDay() }),
      )
    ).total,
    1107,
  );
  assert.equal(
    (await store.history(new URLSearchParams({ q: "%_" }))).total,
    1,
  );
  assert.equal(
    (await store.history(new URLSearchParams({ q: "SOURCE B" }))).total,
    1,
  );
  const original = exported.find((l) => l.url === baseline[0].url);
  await save(source, [{ ...baseline[0], lastmod: "2026-12-01" }]);
  const changed = (
    await store.history(new URLSearchParams({ day: "2026-12-01" }))
  ).links[0];
  assert.equal(changed.url, original.url);
  assert.equal(changed.first_seen, original.first_seen);
  assert.equal(changed.baseline, 1);
  assert.equal(changed.is_new_domain, 0);
  assert.equal(
    (await store.history(new URLSearchParams({ day: "2020-01-02" }))).total,
    552,
  );
  await save(source, [{ url: "https://new.example/new", lastmod: null }]);
  const newer = (
    await store.history(new URLSearchParams({ q: "https://new.example/new" }))
  ).links[0];
  assert.equal(newer.baseline, 0);
  assert.equal(newer.lastmod, null);
  assert.equal(
    (await store.history(new URLSearchParams({ page: "500" }))).links.length,
    0,
  );
  for (const input of [
    { day: "2026-02-30" },
    { dateField: "url;DROP TABLE links" },
    { page: "0" },
    { page: "1.2" },
    { pageSize: "501" },
    { analysis: "invalid" },
  ]) {
    await assert.rejects(
      async () => store.history(new URLSearchParams(input)),
      TypeError,
    );
  }
}
