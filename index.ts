import { vercelResearch } from "./cloud/src/hosting/vercel.js";
import express from "express";
import { createApp } from "./cloud/src/routes.js";
import { configured } from "./cloud/src/config.js";
import { website } from "./cloud/src/website.js";

const { db, config } = configured();
export default createApp(db, { ...config, research: vercelResearch(db).research }, website(express()));
