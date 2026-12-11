import { splitDeclarations, translateDeclaration } from "../css/panel-css.ts";
import { UiAssets } from "../ui-assets.ts";

/** Inline elements rich text may use. Anything else keeps its text and loses the tag. */
const ALLOWED_TAGS = new Set(["b", "strong", "i", "em", "u", "s", "small", "big", "sub", "sup", "code", "mark", "span", "a", "br", "font", "p", "div", "label"]);

/** Elements dropped with their content (code and embedded documents, never shown as text). */
const DROPPED_TAGS = new Set(["script", "style", "template", "iframe", "object", "embed", "noscript", "svg", "math"]);

/** Attributes kept on allowed elements. */
const ALLOWED_ATTRIBUTES = new Set(["class", "style", "href", "title", "color"]);

/**
 * Parse rich label markup (the engine's `Label.IsRich` HTML) into safe DOM: only inline formatting elements and links
 * survive, with `class`, `style` (through the engine stylesheet dialect), `href` (http, https or a custom scheme;
 * never script) and `title`; classes are lowercased like every engine class. Text is never interpreted as code.
 */
export function sanitizeRichText(markup: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = markup;
  const out = document.createDocumentFragment();
  copyChildren(template.content, out);
  return out;
}

/** Copy `source`'s children into `target`, keeping only what rich text allows. */
function copyChildren(source: ParentNode, target: Node): void {
  for (const node of Array.from(source.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      target.appendChild(document.createTextNode(node.textContent ?? ""));
      continue;
    }

    if (node.nodeType !== Node.ELEMENT_NODE)
      continue;

    const element = node as Element;
    const tag = element.tagName.toLowerCase();
    if (DROPPED_TAGS.has(tag))
      continue;

    if (!ALLOWED_TAGS.has(tag)) {
      copyChildren(element, target);
      continue;
    }

    const copy = document.createElement(tag === "font" ? "span" : tag);
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (!ALLOWED_ATTRIBUTES.has(name))
        continue;

      if (name === "class") {
        copy.setAttribute("class", attribute.value.toLowerCase());
      } else if (name === "style") {
        for (const [property, value] of splitDeclarations(attribute.value))
          for (const [css, text] of translateDeclaration(property, value, { assetUrl: UiAssets.cssUrl }))
            (copy as HTMLElement).style.setProperty(css, text);
      } else if (name === "href") {
        const href = attribute.value.trim();
        if (!/^(javascript|data|vbscript):/i.test(href)) {
          copy.setAttribute("href", attribute.value);
          if (tag === "a" && /^https?:\/\//i.test(href)) {
            copy.setAttribute("target", "_blank");
            copy.setAttribute("rel", "noopener noreferrer");
          }
        }
      } else if (name === "color") {
        (copy as HTMLElement).style.color = attribute.value;
      } else {
        copy.setAttribute(name, attribute.value);
      }
    }

    copyChildren(element, copy);
    target.appendChild(copy);
  }
}
