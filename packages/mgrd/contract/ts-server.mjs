import { join } from "node:path";
import { createIngress } from "../src/ingress.ts";
import { openStore } from "../src/store.ts";

const server = createIngress(openStore(join(process.argv[2], "state.db")));
server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
