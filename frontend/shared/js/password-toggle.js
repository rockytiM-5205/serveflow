/* An eye button inside a password box: tap it to see what you typed, tap again to hide it. Used by every password field
 * (the shared form builder and the static sign-in page). The icons are drawn here so nothing depends on a sprite file. */
const SVG = "http://www.w3.org/2000/svg";

function eyeIcon(off) {
  const svg = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "icon" })) svg.setAttribute(k, v);
  const shapes = off
    ? [["path", { d: "M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" }], ["line", { x1: "1", y1: "1", x2: "23", y2: "23" }]]
    : [["path", { d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" }], ["circle", { cx: "12", cy: "12", r: "3" }]];
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  }
  return svg;
}

/** Wraps a password <input> with the eye button. Returns the wrapper; the caller puts it where the input was. */
export function passwordField(input) {
  const wrapper = document.createElement("span");
  wrapper.setAttribute("class", "password-field");
  const button = document.createElement("button");
  button.setAttribute("type", "button");
  button.setAttribute("class", "password-toggle");
  const show = (visible) => {
    input.setAttribute("type", visible ? "text" : "password");
    button.setAttribute("aria-pressed", visible ? "true" : "false");
    button.setAttribute("aria-label", visible ? "Hide password" : "Show password");
    button.replaceChildren(eyeIcon(visible));
  };
  button.addEventListener("click", () => { show(input.getAttribute("type") === "password"); input.focus?.(); });
  show(false);
  wrapper.append(input, button);
  return wrapper;
}

/** For an input that is already on the page (the static sign-in form): swap it for the wrapped version in place. */
export function enhancePasswordInput(input) {
  if (!input || input.parentNode?.className === "password-field") return;
  const marker = document.createElement("span");
  input.replaceWith(marker);
  marker.replaceWith(passwordField(input));
}
