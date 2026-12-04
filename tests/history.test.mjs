import { test } from "node:test";
import { openStore } from "../server/store.mjs";
import { checkHistory } from "./history-contract.mjs";

test("local SQLite full history, pagination, date filters and updated lastmod", async (t) => {
  const store = openStore(":memory:");
  t.after(() => store.db.close());
  await checkHistory(store, (id, items) => {
    const source = store.source(id);
    return store.commit(source, items, store.start(source, "manual"), "manual");
  });
});
