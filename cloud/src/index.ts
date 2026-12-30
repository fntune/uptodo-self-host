import express from "express";
import { createApp } from "./routes.js";
import { configured } from "./config.js";
import { website } from "./website.js";

const { db, config } = configured();
export default createApp(db, config, website(express()));
