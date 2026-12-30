import { vercelRuntime } from "../cloud/src/hosting/vercel.js";

export default (await vercelRuntime()).housekeeping;
