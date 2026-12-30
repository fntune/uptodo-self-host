import type { RuneIconName } from "./paths";
import { runePaths } from "./paths";

export function createIcon(name: RuneIconName): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false", "data-rune": name })) icon.setAttribute(key, value);
  for (const d of runePaths[name]) {
    const path = document.createElementNS(namespace, "path");
    path.setAttribute("d", d);
    icon.append(path);
  }
  return icon;
}
