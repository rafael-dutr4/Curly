import { layout } from "../layout/layout.ts";
import { attachInteraction } from "../render/interact.ts";
import { renderDiagram } from "../render/svg.ts";
import { attachViewport, fit } from "../render/viewport.ts";
import { toJsonSchema, toMongoValidators } from "../export/jsonschema.ts";
import { diagramSvg, svgToPng } from "../export/image.ts";
import { sampleDocuments } from "../export/samples.ts";
import { locale, onLocaleChange, t } from "../i18n/locale.ts";
import { isMessageKey } from "../i18n/messages.ts";
import { applyTheme, otherTheme, systemTheme, type Theme } from "./appearance.ts";
import { attachLanguage } from "./language.ts";
import { createDocument, type CurlyDocument } from "./document.ts";
import { chooseExample, confirmDiscard } from "./dialog.ts";
import { downloadBlob, downloadJson } from "./download.ts";
import { EXAMPLES, pathFor } from "./examples.ts";
import { type FileHandleLike, openModel, saveModel } from "./files.ts";
import { attachEditor, attachHistoryShortcuts } from "./editor.ts";
import { DEFAULT_PROJECT_NAME, nameFromFileName, toFileName } from "./project.ts";
import {
  loadBuffer,
  loadProjectName,
  loadTheme,
  loadUnnest,
  saveBuffer,
  saveProjectName,
  saveTheme,
  saveUnnest,
} from "./storage.ts";
import { starter } from "./starter.ts";
import { attachTooltips } from "./tooltip.ts";

/**
 * Wiring, and nothing else. The pipeline runs in one direction:
 *
 *   document (a string)
 *     -> compile (lex, parse, resolve)
 *     -> layout   (geometry)
 *     -> render   (SVG)
 *
 * and every change, whether typed or made on the diagram, goes back through
 * the document rather than touching the screen directly.
 */

// The language comes first: every label below is read out of the table, so the
// page must know which one it is speaking before anything is written.
attachLanguage();
attachTooltips();
wireTheme();

const textarea = document.getElementById("source") as HTMLTextAreaElement | null;
const diagnostics = document.getElementById("diagnostics");
const svg = document.getElementById("diagram") as SVGSVGElement | null;

if (textarea && diagnostics && svg) {
  const model = createDocument(loadBuffer() ?? starter(locale()));

  /**
   * How the model is drawn, which is not part of the model.
   *
   * Unnesting changes no text and is not written to the file: two people
   * reading the same `.curly` can look at it differently, and the diff is the
   * same either way. It is remembered across a reload the way the theme is,
   * because it is the same kind of choice.
   */
  let unnest = loadUnnest();
  const drawing = (): ReturnType<typeof layout> => layout(model.compilation().model, { unnest });

  const workspace = document.getElementById("workspace");
  const sourceToggle = document.getElementById("toggle-source") as HTMLButtonElement | null;

  /** Reveal the text pane, used by the Source button and by clicking a diagnostic. */
  const showSource = (visible: boolean): void => {
    workspace?.classList.toggle("source-hidden", !visible);
    sourceToggle?.setAttribute("aria-pressed", String(visible));
  };

  sourceToggle?.addEventListener("click", () => {
    showSource(workspace?.classList.contains("source-hidden") ?? true);
  });

  // A finding selects its span in the textarea, which is no use if the
  // textarea is not on screen.
  attachEditor(
    {
      textarea,
      mirror: document.getElementById("highlight-code")!,
      gutter: document.getElementById("gutter-lines")!,
      band: document.getElementById("line-band")!,
      list: diagnostics,
    },
    model,
    () => showSource(true),
  );
  attachHistoryShortcuts(window, model);

  const rect = svg.getBoundingClientRect();
  const aspect = rect.height > 0 ? rect.width / rect.height : 1.5;
  const viewport = attachViewport(svg, fit(drawing(), aspect));

  attachInteraction({
    svg,
    surface: svg.parentElement ?? document.body,
    document: model,
    view: viewport.get,
  });

  const draw = (): void => {
    renderDiagram(svg, drawing());
  };

  /**
   * Refit when a whole model arrives, and only then.
   *
   * Refitting on every change would fight the user by moving the view while
   * they work. But a model that was just opened has nothing to do with
   * wherever the last one was zoomed to, and keeping the old view makes a
   * freshly loaded file look like a handful of dots in a corner.
   */
  const refit = (): void => {
    const size = svg.getBoundingClientRect();
    viewport.set(fit(drawing(), size.height > 0 ? size.width / size.height : 1.5));
  };

  wireUnnest();

  const project = createProjectName();
  wireFiles(model, project);

  /**
   * Exporting a model that does not resolve would produce a schema with holes
   * in it, so the buttons turn off while there are errors rather than handing
   * over something quietly wrong. Warnings are fine.
   */
  const exporters: [string, () => void][] = [
    ["export-schema", () => downloadJson(project.fileName(".schema.json"), toJsonSchema(model.compilation().model))],
    [
      "export-validator",
      () => downloadJson(project.fileName(".validators.json"), toMongoValidators(model.compilation().model)),
    ],
    ["export-samples", () => downloadJson(project.fileName(".samples.json"), sampleDocuments(model.compilation().model))],
    [
      "export-png",
      () => {
        // The picture takes the page's own background, so a dark diagram does
        // not arrive as dark text on nothing.
        const background = getComputedStyle(document.body).backgroundColor;
        void svgToPng(diagramSvg(svg, drawing(), background))
          .then((blob) => downloadBlob(project.fileName(".png"), blob))
          .catch(() => {
            // Nothing to fall back to, and a thrown promise in the console is
            // less use than saying so where the other problems are said.
            diagnostics.replaceChildren(errorItem(t("export.pngFailed")));
          });
      },
    ],
  ];

  const buttons = exporters.map(([id, run]) => {
    const button = document.getElementById(id) as HTMLButtonElement | null;
    button?.addEventListener("click", (event) => {
      // Off, but still hoverable and focusable, so the tip can say why.
      if (button.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
        return;
      }
      run();
    });
    // The markup already explains what each export is. Keep that and add the
    // reason on top when the button is off, rather than replacing it. The key
    // is kept rather than the words, so the explanation is still in the right
    // language after the interface is switched.
    return { button, tip: button?.dataset.i18nTip ?? "" };
  });

  const updateExports = (): void => {
    const broken = model.compilation().diagnostics.some((d) => d.severity === "error");
    for (const { button, tip } of buttons) {
      if (!button) continue;
      const explanation = isMessageKey(tip) ? t(tip) : "";
      // aria-disabled rather than disabled: a disabled control receives no
      // pointer events at all, so it could never explain why it is off.
      button.setAttribute("aria-disabled", String(broken));
      button.dataset.tip = broken ? t("export.blocked", { explanation }) : explanation;
    }
  };

  // The static pass has already put the plain explanation back by now, so this
  // only has to add the reason a disabled button is disabled.
  onLocaleChange(updateExports);

  /**
   * Typing debounces; anything else draws at once.
   *
   * A full reparse is microseconds, so the debounce is not about the parser.
   * It is about not rebuilding a few hundred SVG elements between two letters
   * of a word. A gesture has no such problem: there is one of it, and the
   * result has to appear under the pointer immediately.
   */
  let pending: number | undefined;
  model.subscribe((change) => {
    saveBuffer(change.source);
    updateExports();
    if (change.origin === "typing") {
      if (pending !== undefined) clearTimeout(pending);
      pending = setTimeout(draw, 150);
      return;
    }
    if (pending !== undefined) clearTimeout(pending);
    draw();
    if (change.origin === "load") refit();
  });

  draw();
  updateExports();

  /**
   * The Unnest switch. Redrawing is not enough on its own: the boxes end up
   * somewhere completely different, so the view is refitted the way it is for
   * a freshly loaded model, rather than leaving the diagram scrolled to where
   * something used to be.
   */
  function wireUnnest(): void {
    const button = document.getElementById("toggle-unnest") as HTMLButtonElement | null;
    button?.setAttribute("aria-pressed", String(unnest));
    button?.addEventListener("click", () => {
      unnest = !unnest;
      saveUnnest(unnest);
      button.setAttribute("aria-pressed", String(unnest));
      draw();
      refit();
    });
  }
}

function errorItem(message: string): HTMLLIElement {
  const item = document.createElement("li");
  item.className = "error";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = t("export.label");
  const text = document.createElement("span");
  text.textContent = message;
  item.append(label, text);
  return item;
}

/**
 * The theme, wired before anything else so the page never paints in the wrong
 * palette and then corrects itself.
 *
 * With no stored choice the system decides, which is why nothing is written to
 * the root element until someone actually picks a side.
 */
function wireTheme(): void {
  const stored = loadTheme();
  let theme: Theme = stored ?? systemTheme();
  if (stored) applyTheme(stored);

  const button = document.getElementById("toggle-theme") as HTMLButtonElement | null;

  const label = (): void => {
    if (!button) return;
    const target = otherTheme(theme);
    button.textContent = target === "dark" ? t("theme.dark") : t("theme.light");
    button.dataset.tip = t("theme.tip", { theme: target === "dark" ? t("theme.name.dark") : t("theme.name.light") });
  };

  onLocaleChange(label);

  button?.addEventListener("click", () => {
    theme = otherTheme(theme);
    applyTheme(theme);
    saveTheme(theme);
    label();
  });

  label();

  // Follow the system while no explicit choice has been made, so a machine
  // that switches at sunset still switches the page.
  globalThis.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", (event) => {
    if (loadTheme()) return;
    theme = event.matches ? "dark" : "light";
    label();
  });
}

export interface ProjectName {
  get(): string;
  set(name: string): void;
  /** The project name turned into a download filename, such as `blog.samples.json`. */
  fileName(suffix: string): string;
}

/**
 * The project name, shown in the toolbar and used to name everything that
 * leaves the application.
 */
function createProjectName(): ProjectName {
  const input = document.getElementById("project-name") as HTMLInputElement | null;
  let name = loadProjectName() ?? DEFAULT_PROJECT_NAME;

  const render = (): void => {
    if (input && input.value !== name) input.value = name;
  };

  const set = (next: string): void => {
    name = next.trim() || DEFAULT_PROJECT_NAME;
    saveProjectName(name);
    render();
  };

  input?.addEventListener("input", () => {
    // Store what was typed, but do not fight the caret by rewriting the field
    // while it is being edited. An empty box falls back to the default only
    // once it is left.
    name = input.value.trim() || DEFAULT_PROJECT_NAME;
    saveProjectName(name);
  });
  input?.addEventListener("blur", () => set(input.value));
  input?.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter") input.blur();
  });

  render();
  return { get: () => name, set, fileName: (suffix) => toFileName(name, suffix) };
}

/**
 * Open, Save, and the example menu.
 *
 * The open file's handle is remembered so Save writes back to it instead of
 * dropping a second copy in the downloads folder. Loading anything new clears
 * the handle, because saving after that should ask where to put it rather
 * than quietly overwrite the file that happens to still be open.
 */
function wireFiles(model: CurlyDocument, project: ProjectName): void {
  let handle: FileHandleLike | null = null;

  /**
   * The text as it was the last time it was loaded or saved. Anything else on
   * screen is unsaved work, and replacing it has to be asked about first.
   *
   * Comparing the whole string is exact and costs nothing at this size, which
   * beats a dirty flag that has to be cleared in every path that changes the
   * document and goes wrong the first time one is missed.
   */
  let pristine = model.source();
  const isDirty = (): boolean => model.source() !== pristine;

  /** True when it is safe to throw the current model away. */
  const mayReplace = async (what: string): Promise<boolean> => {
    if (!isDirty()) return true;
    return confirmDiscard(t("discard.title"), t("discard.detail", { what }));
  };

  document.getElementById("file-open")?.addEventListener("click", async () => {
    if (!(await mayReplace(t("discard.what.model")))) return;
    const opened = await openModel();
    if (!opened) return;
    handle = opened.handle;
    // The file names the project, which then names every export.
    project.set(nameFromFileName(opened.name));
    model.set(opened.text, "load");
    pristine = opened.text;
  });

  document.getElementById("file-save")?.addEventListener("click", async () => {
    const saved = model.source();
    handle = await saveModel(saved, handle, project.fileName(".curly"));
    // Saved is saved whether it went to a handle or to the downloads folder.
    pristine = saved;
  });

  document.getElementById("load-example")?.addEventListener("click", async () => {
    // Asked before the chooser opens, so a cancelled confirmation does not
    // leave a second dialog behind it.
    if (!(await mayReplace(t("discard.what.example")))) return;

    const example = await chooseExample(EXAMPLES);
    if (!example) return;

    const response = await fetch(pathFor(example, locale()));
    if (!response.ok) return;

    const text = await response.text();
    handle = null;
    project.set(nameFromFileName(example.path));
    model.set(text, "load");
    pristine = text;
  });
}
