import { createIngress, port } from "./ingress.ts";
import { openStore } from "./store.ts";

const store = openStore();
createIngress(store)
  .on("error", (error) => {
    console.error(`${new Date().toISOString()} ${error.message}`);
    process.exit(1);
  })
  .listen(port, "127.0.0.1");
