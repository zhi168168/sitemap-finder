import { createClient } from "@libsql/client/web";
import { waitUntil, attachDatabasePool } from "@vercel/functions";
import pg from "pg";
import { openCloudStore } from "../server/cloud-store.mjs";
import { createCloudHandler } from "../server/cloud-handler.mjs";
import { openPostgresStore } from "../server/postgres-store.mjs";
import { postgresUrl } from "../server/cloud-config.mjs";
let storePromise;
let pool;
export default createCloudHandler({
  getStore() {
    if (!storePromise) {
      const url = postgresUrl();
      if (url && !pool) {
        pool = new pg.Pool({
          connectionString: url,
          max: 3,
          connectionTimeoutMillis: 15000,
          idleTimeoutMillis: 30000,
        });
        pool.on("error", () =>
          console.error("PostgreSQL 连接中断，后续请求将尝试重新连接"),
        );
        attachDatabasePool(pool);
      }
      storePromise = (
        url
          ? openPostgresStore(pool)
          : openCloudStore(
              createClient({
                url: process.env.TURSO_DATABASE_URL,
                authToken: process.env.TURSO_AUTH_TOKEN,
              }),
            )
      ).catch((error) => {
        storePromise = undefined;
        throw error;
      });
    }
    return storePromise;
  },
  defer: waitUntil,
});
