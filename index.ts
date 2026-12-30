import { vercelRuntime } from "./cloud/src/hosting/vercel.js";
import express from "express";
import { createApp } from "./cloud/src/routes.js";
import { website } from "./cloud/src/website.js";

const { db, config } = await vercelRuntime();
export default createApp(db, config, website(express()));
