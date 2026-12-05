import assert from "node:assert/strict";
import { processKeywordQueue } from "../server/keywords.mjs";

export async function checkKeywordQueue(store, save) {
  const first = await store.add("Keywords", "https://one.example/sitemap.xml");
  const second = await store.add("Second", "https://two.example/sitemap.xml");
  const items = [
    {
      url: "https://one.example/create/grinch-snowball-fight-ai-trend",
      lastmod: null,
    },
    { url: "https://one.example/create/free-pdf-editor", lastmod: null },
  ];
  await save(first, items);
  await save(second, [
    {
      url: "https://two.example/grinch-snowball-fight-ai-trend",
      lastmod: null,
    },
  ]);
  assert.equal(
    (await store.history(new URLSearchParams())).links[0].keyword.length > 0,
    true,
  );
  assert.equal(await store.seedKeywords(100), 3);
  assert.equal(await store.seedKeywords(100), 0);
  assert.equal((await store.keywordStatus()).pending, 2);
  const jobs = await store.claimKeywords(10);
  assert.equal(jobs.length, 2);
  assert.equal((await store.claimKeywords(10)).length, 0);
  await store.finishKeyword(
    jobs[0],
    {
      keyword: jobs[0].keyword,
      verdict: "不适合",
      intent: "用户想完成任务",
      reason: "需要验证需求",
      product: "提供在线工具",
      risks: "竞争",
    },
    "model-test",
  );
  await store.failKeyword(jobs[1], "AI 接口鉴权失败，请检查 AI_API_KEY");
  assert.equal((await store.claimKeywords(10)).length, 0);
  await store.enqueueKeywords(first, items);
  assert.equal((await store.keywordStatus()).done, 1);
  assert.equal((await store.keywordStatus()).pending, 0);
  await store.retryKeywords();
  assert.equal((await store.keywordStatus()).pending, 1);
  let calls = 0;
  const fetcher = async (url, options) => {
    calls++;
    assert.equal(options.headers.Authorization, "Bearer test-key");
    const input = JSON.parse(options.body);
    const keywords = JSON.parse(input.input).keywords;
    return new Response(
      JSON.stringify({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  results: keywords.map((keyword) => ({
                    keyword,
                    verdict: "适合",
                    intent: "在线处理文件",
                    reason: "有重复使用场景",
                    product: "按量收费",
                    risks: "竞品多",
                  })),
                }),
              },
            ],
          },
        ],
      }),
    );
  };
  const result = await processKeywordQueue(store, {
    env: { AI_API_KEY: "test-key" },
    fetcher,
  });
  assert.equal(calls, 1);
  assert.equal(result.done, 2);
  const history = await store.history(new URLSearchParams());
  assert.ok(
    history.links.every(
      (row) => row.analysis_status === "done" && row.ai_analysis,
    ),
  );
  for (const verdict of ["适合", "谨慎", "不适合"]) {
    const filtered = await store.history(
      new URLSearchParams({ analysis: verdict, pageSize: "1" }),
    );
    assert.equal(
      filtered.total,
      history.links.filter((link) => link.ai_analysis.verdict === verdict)
        .length,
    );
    assert.ok(
      filtered.links.every((link) => link.ai_analysis.verdict === verdict),
    );
  }
  assert.equal(
    (await store.history(new URLSearchParams({ analysis: "done" }))).total,
    3,
  );
  assert.equal(
    (await store.history(new URLSearchParams({ analysis: "pending" }))).total,
    0,
  );
  assert.equal(
    (
      await store.history(
        new URLSearchParams({
          analysis: "适合",
          source: first,
          q: jobs[1].keyword,
        }),
      )
    ).total,
    1,
  );
  assert.equal(
    history.links.find((row) => row.keyword === jobs[1].keyword).analysis_model,
    "gpt-6.1-sol",
  );
  await processKeywordQueue(store, {
    env: { AI_API_KEY: "test-key" },
    fetcher,
  });
  assert.equal(calls, 1);
  const newItems = [
    { url: "https://one.example/brand-new-tool", lastmod: null },
  ];
  await save(first, newItems);
  await store.enqueueKeywords(first, newItems, 10);
  let failedCalls = 0;
  const failure = await processKeywordQueue(store, {
    env: { AI_API_KEY: "test-key" },
    fetcher: async () => {
      failedCalls++;
      return new Response("secret upstream body", { status: 401 });
    },
  });
  assert.equal(failedCalls, 1);
  assert.equal(failure.blocked, true);
  assert.equal(failure.error, 1);
  assert.equal(failure.lastError.includes("secret"), false);
  assert.equal((await store.history(new URLSearchParams())).total, 4);
  assert.deepEqual(await processKeywordQueue(store, { env: {} }), {
    configured: false,
    processed: 0,
  });

  const leases = await Promise.all(
    Array.from({ length: 8 }, () => store.acquireAnalysisWorker()),
  );
  assert.equal(leases.filter(Boolean).length, 4);
  const lease = leases.find(Boolean);
  await store.releaseAnalysisWorker("stale-worker");
  assert.equal(await store.acquireAnalysisWorker(), null);
  const busy = await processKeywordQueue(store, {
    env: { AI_API_KEY: "test-key" },
    fetcher,
  });
  assert.equal(busy.workerBusy, true);
  await store.releaseAnalysisWorker(lease);
  const replacement = await store.acquireAnalysisWorker();
  assert.ok(replacement);
  assert.equal(await store.acquireAnalysisWorker(), null);
  await Promise.all(
    [...leases.filter(Boolean), replacement].map((id) =>
      store.releaseAnalysisWorker(id),
    ),
  );

  const old = [{ url: "https://one.example/old-tool", lastmod: "2000-01-01" }];
  await save(first, old);
  await store.enqueueKeywords(first, old);
  assert.equal(await store.analysisDays(), 30);
  assert.equal((await store.keywordStatus()).pending, 0);
  assert.equal((await store.claimKeywords(10)).length, 0);
  await store.setAnalysisDays(0);
  assert.equal((await store.keywordStatus()).pending, 1);
  const oldJobs = await store.claimKeywords(10);
  assert.equal(oldJobs[0].keyword, "old tool");
  await store.failKeyword(oldJobs[0], "test");
  await store.setAnalysisDays(7);
  assert.equal((await store.keywordStatus()).error, 1);
  await assert.rejects(store.setAnalysisDays(-1), TypeError);
  await store.recordAnalysisDispatch(
    "后台续跑请求失败（HTTP 403），队列已保存",
  );
  assert.match((await store.keywordStatus()).dispatchError, /HTTP 403/);
  await store.recordAnalysisDispatch();
  assert.equal((await store.keywordStatus()).dispatchError, null);
  await store.deferAnalysisRetry();
  assert.ok((await store.keywordStatus()).retryAfter > Date.now());
}
