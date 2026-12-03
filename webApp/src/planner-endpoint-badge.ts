import type { PlannerSide } from "./contracts";
import { element } from "./dom";

const svgNamespace = "http://www.w3.org/2000/svg";
const fontFamily = "Inter, Roboto, system-ui, sans-serif";

/** Centre the visible letter, independently of the surrounding text's line height. */
export function endpointBadge(side: PlannerSide) {
  const letter = side === "origin" ? "A" : "B";
  const badge = element("span", `planner-endpoint-badge planner-endpoint-${side}`);
  badge.setAttribute("aria-hidden", "true");
  const context = document.createElement("canvas").getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable");
  context.font = `760 100px ${fontFamily}`;
  const metrics = context.measureText(letter);
  const glyph = document.createElementNS(svgNamespace, "svg");
  glyph.setAttribute("viewBox", "0 0 100 100");
  glyph.setAttribute("class", "planner-endpoint-letter");
  glyph.setAttribute("focusable", "false");
  const text = document.createElementNS(svgNamespace, "text");
  text.setAttribute("x", String(50 + (metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2));
  text.setAttribute("y", String(50 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2));
  text.setAttribute("font-family", fontFamily);
  text.setAttribute("font-size", "100");
  text.setAttribute("font-weight", "760");
  text.setAttribute("fill", "currentColor");
  text.textContent = letter;
  glyph.append(text);
  badge.append(glyph);
  return badge;
}
