import { pluginText } from './i18n.ts';
import type { PluginCodeBlockProps } from "learnharness-plugin-api";
import { CACHE_BYTES, CACHE_ENTRIES, LABELS, checkSource, type Language } from "./contract.ts";
import { sanitizeSvg } from "./svg.ts";
import { TexRunner } from "./tex-runner.ts";

export class RenderCache {
  private entries = new Map<string, { svgs: string[]; bytes: number }>();
  private bytes = 0;
  get(key: string): string[] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key); this.entries.set(key, entry);
    return entry.svgs;
  }
  set(key: string, svgs: string[]): void {
    const encoder = new TextEncoder();
    const bytes = svgs.reduce((total, svg) => total + encoder.encode(svg).byteLength, encoder.encode(key).byteLength);
    const previous = this.entries.get(key);
    if (previous) { this.bytes -= previous.bytes; this.entries.delete(key); }
    if (bytes > CACHE_BYTES) return;
    this.entries.set(key, { svgs, bytes }); this.bytes += bytes;
    while (this.entries.size > CACHE_ENTRIES || this.bytes > CACHE_BYTES) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.bytes; this.entries.delete(oldest);
    }
  }
  clear(): void { this.entries.clear(); this.bytes = 0; }
}

async function smiles(source: string, signal: AbortSignal): Promise<string> {
  const { default: SmilesDrawer } = await import("rich-code-blocks-smiles");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => SmilesDrawer.parse(source.trim(), tree => {
    try {
      const drawer = new SmilesDrawer.SvgDrawer({ scale: 1 });
      const svg = drawer.draw(tree, null, "light");
      // Replace the library's .element/.sub stylesheet with static attributes;
      // generated CSS rules never enter the page or leak into the host.
      const options = drawer.opts as { fontSizeLarge: number; fontSizeSmall: number; fontFamily: string };
      for (const node of svg.querySelectorAll(".element, .sub")) {
        node.setAttribute("font-size", `${node.classList.contains("sub") ? options.fontSizeSmall : options.fontSizeLarge}pt`);
        node.setAttribute("font-family", options.fontFamily);
      }
      resolve(new XMLSerializer().serializeToString(svg));
    } catch (error) { reject(error); }
  }, reject));
}

async function abc(source: string, signal: AbortSignal): Promise<string[]> {
  // Import only the visual rendering entry, not synth/MIDI/editor APIs. The build
  // omits its unused viewport resize listeners (documented in THIRD-PARTY.md).
  const [{ default: renderAbc }, { default: { numberOfTunes } }] = await Promise.all([
    import("abcjs/src/api/abc_tunebook_svg.js"),
    import("abcjs/src/api/abc_tunebook.js"),
  ]);
  signal.throwIfAborted();
  const targets = Array.from({ length: numberOfTunes(source) }, () => document.createElement("div"));
  renderAbc(targets, source, { staffwidth: 700, add_classes: false, selectTypes: false, dragging: false });
  const serializer = new XMLSerializer();
  return targets.flatMap(target => Array.from(target.querySelectorAll("svg"), svg => serializer.serializeToString(svg)));
}

export class RenderService {
  private readonly cache = new RenderCache();
  private tex?: TexRunner;
  private disposed = false;
  private readonly lifetimes = new Set<() => void>();
  stopTex(): void { this.tex?.dispose(); this.tex = undefined; }
  clearCache(): void { this.cache.clear(); }

  async mount(container: HTMLElement, block: PluginCodeBlockProps, disabled?: { message: string; enable: () => Promise<void> }): Promise<() => void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const root = document.createElement("div");
    root.className = "rich-code-blocks";
    root.dataset.language = block.language;
    const raw = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = block.source; raw.append(code); root.append(raw);
    const dispose = () => {
      controller.abort(); this.lifetimes.delete(dispose);
      block.signal.removeEventListener("abort", abort); root.remove();
    };
    if (this.disposed || block.signal.aborted) { dispose(); return dispose; }
    this.lifetimes.add(dispose);
    block.signal.addEventListener("abort", abort, { once: true });
    controller.signal.addEventListener("abort", () => { root.remove(); }, { once: true });
    container.append(root);
    if (disabled) {
      const note = document.createElement("div");
      note.className = "rich-code-blocks__disabled";
      const message = document.createElement("span");
      message.textContent = disabled.message;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = pluginText("Enable rendering");
      const error = document.createElement("span");
      error.setAttribute("role", "alert");
      button.addEventListener("click", async () => {
        button.disabled = true;
        error.textContent = "";
        try { await disabled.enable(); }
        catch (failure) { error.textContent = failure instanceof Error ? failure.message : String(failure); }
        finally { button.disabled = false; }
      }, { signal: controller.signal });
      note.append(message, button, error);
      root.prepend(note);
      return dispose;
    }
    if (block.incomplete) return dispose;
    try {
      const language = block.language as Language;
      checkSource(language, block.source);
      const key = language + "\0" + block.source;
      let output = this.cache.get(key);
      if (!output) {
        if (language === "smiles") output = [await smiles(block.source, controller.signal)];
        else if (language === "abc") output = await abc(block.source, controller.signal);
        else if (language === "tikz") {
          const texController = new AbortController();
          const forwardAbort = () => texController.abort();
          controller.signal.addEventListener("abort", forwardAbort, { once: true });
          const status = document.createElement("div");
          status.className = "rich-code-blocks__status";
          status.setAttribute("role", "status");
          const label = document.createElement("span");
          label.textContent = pluginText("Rendering TeX diagram…");
          const cancel = document.createElement("button");
          cancel.type = "button";
          cancel.textContent = pluginText("Cancel");
          cancel.addEventListener("click", () => texController.abort(), { signal: texController.signal });
          status.append(label, cancel);
          root.prepend(status);
          try {
            this.tex ??= new TexRunner(new URL("./assets/tex-worker.js", import.meta.url), new URL("./assets/tex/", import.meta.url));
            output = [await this.tex.render(block.source, texController.signal)];
          } finally {
            controller.signal.removeEventListener("abort", forwardAbort);
            status.remove();
          }
        } else throw new Error(pluginText("Unsupported code-block language."));
      }
      if (this.disposed || controller.signal.aborted) { dispose(); return dispose; }
      if (!output.length) return dispose;
      const label = pluginText(language === "smiles" ? LABELS.chemicalStructures : language === "abc" ? LABELS.musicalNotation : LABELS.technicalDiagrams);
      const rendered = output.map(source => {
        const svg = sanitizeSvg(source, label, language);
        if (language !== "tikz" || !svg.querySelector("style, foreignObject, link")) return svg;
        const host = document.createElement("div");
        host.style.contain = "paint";
        host.attachShadow({ mode: "open" }).append(svg);
        return host;
      });
      this.cache.set(key, output);
      root.classList.add("rich-code-blocks--rendered");
      root.replaceChildren(...rendered);
      return dispose;
    } catch (error) {
      const wasAborted = controller.signal.aborted;
      dispose();
      if (wasAborted || this.disposed) return dispose;
      throw error; // The public host renderer boundary supplies error + readable raw source.
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const dispose of this.lifetimes) dispose();
    this.lifetimes.clear(); this.stopTex(); this.cache.clear();
  }
}
