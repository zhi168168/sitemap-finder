import { createClient } from "@libsql/client/web";
import { waitUntil } from "@vercel/functions";
import { openCloudStore } from "../server/cloud-store.mjs";
import { createCloudHandler } from "../server/cloud-handler.mjs";
let storePromise;
export default createCloudHandler({
  getStore() {
    if (!storePromise) {
      storePromise = openCloudStore(
        createClient({
          url: process.env.TURSO_DATABASE_URL,
          authToken: process.env.TURSO_AUTH_TOKEN,
        }),
      ).catch((error) => {
        storePromise = undefined;
        throw error;
      });
    }
    return storePromise;
  },
  defer: waitUntil,
});
