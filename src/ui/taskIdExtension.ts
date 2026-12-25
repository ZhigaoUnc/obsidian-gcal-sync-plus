import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";

const ID_RE = / ?<!--\s*task-id:\s*[a-z0-9]{6,32}\s*-->/gi;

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

function buildDecorations(view: EditorView): DecorationSet {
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

  constructor(view: EditorView) {
    this.decorations = buildDecorations(view);
  }

  update(update: ViewUpdate): void {
    if (update.docChanged || update.viewportChanged) {
      this.decorations = buildDecorations(update.view);
    }
  }
}

/**
 * Hides `<!-- task-id: ... -->` comments only in the visible editor ranges.
 * Decorations are recomputed only when text or viewport changes.
 */
export function taskIdHidingExtension() {
  return ViewPlugin.fromClass(TaskIdHiderPlugin, {
    decorations: (plugin) => plugin.decorations,
  });
}
