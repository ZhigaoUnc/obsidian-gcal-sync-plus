import { RangeSetBuilder, StateEffect } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";

const ID_RE = / ?<!--\s*task-id:\s*[a-z0-9]{6,32}\s*-->/gi;

let hideTaskIds = true;
const activeViews = new Set<EditorView>();
const visibilityEffect = StateEffect.define<boolean>();

class HiddenTaskIdWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "gcal-sync-plus-hidden-task-id";
    return span;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(view: EditorView, enabled: boolean): DecorationSet {
  if (!enabled) return Decoration.none;
  const matches: Array<{ from: number; to: number }> = [];
  const seen = new Set<number>();
  for (const range of view.visibleRanges) {
    let pos = range.from;
    while (pos <= range.to) {
      const line = view.state.doc.lineAt(pos);
      ID_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = ID_RE.exec(line.text)) !== null) {
        const from = line.from + match.index;
        const to = from + match[0].length;
        if (!seen.has(from)) {
          seen.add(from);
          matches.push({ from, to });
        }
      }
      if (line.to >= range.to) break;
      pos = line.to + 1;
    }
  }
  matches.sort((a, b) => a.from - b.from);
  const builder = new RangeSetBuilder<Decoration>();
  const deco = Decoration.replace({ widget: new HiddenTaskIdWidget() });
  for (const match of matches) {
    if (match.to > match.from) builder.add(match.from, match.to, deco);
  }
  return builder.finish();
}

class TaskIdHiderPlugin {
  decorations: DecorationSet;

  constructor(private readonly view: EditorView) {
    activeViews.add(view);
    this.decorations = buildDecorations(view, hideTaskIds);
  }

  update(update: ViewUpdate): void {
    const visibilityChanged = update.transactions.some((tr) =>
      tr.effects.some((effect) => effect.is(visibilityEffect))
    );
    if (update.docChanged || update.viewportChanged || visibilityChanged) {
      this.decorations = buildDecorations(update.view, hideTaskIds);
    }
  }

  destroy(): void {
    activeViews.delete(this.view);
  }
}

/**
 * Hides `<!-- task-id: ... -->` comments in visible editor ranges when enabled.
 * Decorations are recomputed only when text, viewport, or the setting changes.
 */
export function taskIdHidingExtension() {
  return ViewPlugin.fromClass(TaskIdHiderPlugin, {
    decorations: (plugin) => plugin.decorations,
  });
}

/** Updates open editors immediately when the hide-task-IDs setting changes. */
export function setTaskIdHidingEnabled(enabled: boolean): void {
  hideTaskIds = enabled;
  for (const view of activeViews) {
    view.dispatch({ effects: visibilityEffect.of(enabled) });
  }
}
