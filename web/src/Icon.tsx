import { runePaths } from "@uptodo/icons";
import type { RuneIconName } from "@uptodo/icons";

export type IconName = RuneIconName | "mark";

export function Icon({ name }: { name: IconName }) {
  const paths = name === "mark" ? ["M3 3h18v18H3z M7 8h10 M7 12h10 M7 16h6"] : runePaths[name];
  return <svg aria-hidden="true" focusable="false" data-rune={name === "mark" ? undefined : name} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "mark" ? 1.5 : 2} strokeLinecap="round" strokeLinejoin="round">{paths.map((d, index) => <path key={index} d={d} />)}</svg>;
}
