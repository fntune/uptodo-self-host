import { configured } from "../src/config.js";
import { worker } from "./runtime.js";

const { db, config } = configured(process.env, true);
export default worker(db, config);
