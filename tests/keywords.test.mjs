import { test } from "node:test";
import assert from "node:assert/strict";
import {
  keywordOf,
  analyzeKeywords,
  parseAnalysis,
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
