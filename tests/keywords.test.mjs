import { test } from "node:test";
import assert from "node:assert/strict";
import {
  keywordOf,
  analyzeKeywords,
  parseAnalysis,
  processKeywordQueue,
  AI_REQUEST_TIMEOUT_MS,
} from "../server/keywords.mjs";
import { openStore } from "../server/store.mjs";
import { checkKeywordQueue } from "./keyword-contract.mjs";

test("extract keyword from decoded final URL segment without query or fragment", () => {
  assert.equal(
    keywordOf(
      "https://www.media.io/ai/effect/create/grinch-snowball-fight-ai-trend?ref=a#test",
    ),
    "grinch snowball fight ai trend",
  );
  assert.equal(
    keywordOf("https://example.com/path/hello_world.html/"),
    "hello world",
  );
  assert.equal(
    keywordOf("https://example.com/%E5%85%8D%E8%B4%B9-%E5%B7%A5%E5%85%B7"),
    "免费 工具",
  );
  assert.equal(keywordOf("https://example.com/"), "");
  assert.equal(keywordOf("invalid"), "");
});
test("AI parser rejects invented keywords and invalid verdicts", () => {
  assert.throws(() =>
    parseAnalysis('{"results":[{"keyword":"invented","verdict":"适合"}]}', [
      "real",
    ]),
  );
  assert.throws(() =>
    parseAnalysis('{"results":[{"keyword":"real","verdict":"yes"}]}', ["real"]),
  );
});
test("AI API supports Responses and fallback Chat without leaking provider errors", async () => {
  const seen = [];
  const fetcher = async (url, options) => {
    seen.push(url);
    if (url.endsWith("/responses"))
      return new Response("missing", { status: 404 });
    assert.equal(JSON.parse(options.body).messages[0].role, "system");
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                results: [
                  {
                    keyword: "pdf editor",
                    verdict: "谨慎",
                    intent: "编辑PDF",
                    reason: "替代品多",
                    product: "专业批量处理",
                    risks: "获客成本",
                  },
                ],
              }),
            },
          },
        ],
      }),
    );
  };
  const result = await analyzeKeywords(
    ["pdf editor"],
    { baseUrl: "https://provider.example/v1", key: "test", model: "model" },
    { fetcher },
  );
  assert.equal(seen.length, 2);
  assert.equal(result[0].intent, "编辑PDF");
});
test("SQLite keyword queue deduplicates, caches results and isolates AI failure from links", async (t) => {
  const store = openStore(":memory:");
  t.after(() => store.db.close());
  await checkKeywordQueue(store, (id, items) => {
    const source = store.source(id);
    return store.commit(source, items, store.start(source, "manual"), "manual");
  });
});

test("queue defers short budgets, batches ten keywords with four global slots and retains live jobs", async (t) => {
  const store = openStore(":memory:");
  t.after(() => store.db.close());
  const id = store.add("Slow AI", "https://example.com/sitemap.xml");
  const source = store.source(id);
  const items = Array.from({ length: 41 }, (_, n) => ({
    url: `https://example.com/tool-${n}`,
    lastmod: null,
  }));
  store.commit(source, items, store.start(source, "manual"), "manual");
  const batches = [];
  let active = 0,
    peak = 0;
  const analyzed = [];
  const options = {
    env: { AI_API_KEY: "test-key" },
    fetcher: async (_url, request) => {
      const keywords = JSON.parse(JSON.parse(request.body).input).keywords;
      batches.push(keywords.length);
      analyzed.push(...keywords);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            results: keywords.map((keyword) => ({
              keyword,
              verdict: "谨慎",
              intent: "处理文件",
              reason: "需要验证",
              product: "在线工具",
              risks: "竞品多",
            })),
          }),
        }),
      );
    },
  };
  const deferred = await processKeywordQueue(store, {
    ...options,
    budgetMs: 10000,
  });
  assert.equal(deferred.blocked, false);
  assert.equal(deferred.ready, 41);
  assert.deepEqual(batches, []);
  await Promise.all([
    processKeywordQueue(store, { ...options, budgetMs: 250000 }),
    processKeywordQueue(store, { ...options, budgetMs: 250000 }),
  ]);
  assert.equal((await store.keywordStatus()).done, 41);
  assert.deepEqual(
    batches.sort((a, b) => a - b),
    [1, 10, 10, 10, 10],
  );
  assert.equal(peak, 4);
  assert.equal(new Set(analyzed).size, 41);

  // A second worker must not reclaim a request after the old 90-second lease.
  await store.db
    .prepare("UPDATE keyword_analysis SET status='pending',lease_until=0")
    .run();
  t.mock.timers.enable({ apis: ["Date"] });
  const jobs = await store.claimKeywords(1);
  t.mock.timers.tick(AI_REQUEST_TIMEOUT_MS);
  const otherJobs = await store.claimKeywords(10);
  assert.equal(
    otherJobs.some((job) => job.keyword === jobs[0].keyword),
    false,
  );
});
