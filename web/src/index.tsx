import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./style.css";

const root = document.getElementById("app");
if (!root) throw new Error("Application root missing");
createRoot(root).render(<App />);
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => { document.documentElement.dataset.offline = "unavailable"; });
