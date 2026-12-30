import { configured } from "../cloud/src/config.js";
import { vercelResearch } from "../cloud/src/hosting/vercel.js";

const { db } = configured();
export default vercelResearch(db).callback;
