import { EditorState, Extension, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightSpecialChars,
  keymap,
  placeholder,
  rectangularSelection,
  KeyBinding,
} from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { markdown } from '@codemirror/lang-markdown';
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

const baseTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--text)',
    fontSize: 'var(--editor-font, 15.5px)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--mono)',
    lineHeight: '1.75',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '34px 4px 45vh',
    maxWidth: '800px',
    width: '100%',
    margin: '0 auto',
    boxSizing: 'border-box',
    caretColor: 'var(--accent)',
  },
  '.cm-line': { padding: '0' },
  '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
  },
  '.cm-selectionMatch': { backgroundColor: 'var(--selection)' },
  '.cm-searchMatch': { backgroundColor: 'var(--selection)' },
  '.cm-panels': {
    backgroundColor: 'var(--panel)',
    color: 'var(--text)',
    borderColor: 'var(--border)',
  },
  '.cm-panels input, .cm-panels button': {
    backgroundColor: 'var(--panel-2)',
    color: 'var(--text)',
    border: '1px solid var(--border)',
    borderRadius: '6px',
    padding: '3px 6px',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--panel)',
    border: '1px solid var(--border)',
    borderRadius: '6px',
    color: 'var(--text)',
  },
  '.cm-ySelectionInfo': {
    opacity: '1',
    fontFamily: 'var(--sans)',
    fontSize: '10px',
    fontWeight: '600',
    lineHeight: '1.5',
    borderRadius: '4px',
    padding: '1px 5px',
    top: '-1.55em',
    whiteSpace: 'nowrap',
  },
  '.cm-ySelectionCaret': { borderLeftWidth: '2px', borderRightWidth: '2px' },
  '.cm-ai-ghost': {
    color: 'var(--muted-2)',
    opacity: '0.9',
    whiteSpace: 'pre-wrap',
    pointerEvents: 'none',
  },
  '@media (max-width: 520px)': {
    '.cm-content': { padding: '20px 2px 40vh' },
  },
});

/** Couleurs calmes : les marques Markdown restent discrètes, le texte prime. */
const markdownHighlight = HighlightStyle.define([
  { tag: t.heading, color: 'var(--text)', fontWeight: '600' },
  { tag: t.strong, color: 'var(--text)', fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: [t.link, t.url], color: 'var(--accent)' },
  { tag: t.monospace, color: 'var(--muted)' },
  { tag: t.quote, color: 'var(--muted)' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.processingInstruction, color: 'var(--muted-2)' },
  { tag: t.contentSeparator, color: 'var(--muted-2)' },
]);

// ---------------------------------------------------------------------------
// Texte fantôme de l'assistant (suggestion affichée après le curseur)
// ---------------------------------------------------------------------------

export type GhostText = { text: string; pos: number };

class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: GhostWidget) {
    return other.text === this.text;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-ai-ghost';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = this.text;
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

const setGhostEffect = StateEffect.define<GhostText | null>();

const ghostField = StateField.define<GhostText | null>({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged) return null;
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setGhostEffect)) next = effect.value;
    }
    return next;
  },
});

const ghostDecorations = EditorView.decorations.compute([ghostField], (state) => {
  const ghost = state.field(ghostField);
  if (!ghost || !ghost.text) return Decoration.none;
  const pos = Math.min(ghost.pos, state.doc.length);
  return Decoration.set([Decoration.widget({ widget: new GhostWidget(ghost.text), side: 1 }).range(pos)]);
});

export function setGhost(view: EditorView, text: string, pos: number) {
  view.dispatch({ effects: setGhostEffect.of({ text, pos }) });
}

export function getGhost(view: EditorView): GhostText | null {
  return view.state.field(ghostField, false) ?? null;
}

export function clearGhost(view: EditorView) {
  if (view.state.field(ghostField, false)) view.dispatch({ effects: setGhostEffect.of(null) });
}

export type FontSize = number;

export type EditorOptions = {
  parent: HTMLElement;
  ytext: Y.Text;
  awareness: Awareness;
  dark: boolean;
  /** Lecture seule : le texte s'affiche et se sélectionne, mais ne se modifie pas. */
  readOnly?: boolean;
  extraKeymap: KeyBinding[];
  onChange: (docChanged: boolean) => void;
  onSelection: () => void;
};

export type EditorHandle = {
  view: EditorView;
  setTheme: (dark: boolean) => void;
  setFontSize: (px: number) => void;
  destroy: () => void;
};

export function createEditor(options: EditorOptions): EditorHandle {
  const undoManager = new Y.UndoManager(options.ytext, {
    trackedOrigins: new Set([null]),
  });

  const state = EditorState.create({
    extensions: [
      highlightSpecialChars(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      rectangularSelection(),
      crosshairCursor(),
      indentOnInput(),
      bracketMatching(),
      highlightSelectionMatches(),
      markdown({ addKeymap: false }),
      EditorView.lineWrapping,
      keymap.of([
        ...options.extraKeymap,
        ...yUndoManagerKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        indentWithTab,
      ]),
      syntaxHighlighting(markdownHighlight),
      ghostField,
      ghostDecorations,
      baseTheme,
      EditorState.readOnly.of(Boolean(options.readOnly)),
      EditorView.editable.of(!options.readOnly),
      yCollab(options.ytext, options.awareness, { undoManager }),
      placeholder('Écrivez ici…'),
      EditorView.contentAttributes.of({
        spellcheck: 'true',
        'aria-label': 'Document collaboratif',
        autocapitalize: 'sentences',
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) options.onChange(true);
        if (update.selectionSet || update.docChanged) options.onSelection();
      }),
    ],
  });

  const view = new EditorView({ state, parent: options.parent });
  const parent = options.parent;
  parent.style.setProperty('--editor-font', `${loadFontSize()}px`);

  return {
    view,
    // Les couleurs passent par les variables CSS : rien à reconfigurer.
    setTheme(_dark: boolean) {},
    setFontSize(px: number) {
      const size = Math.min(22, Math.max(12, Math.round(px)));
      parent.style.setProperty('--editor-font', `${size}px`);
      localStorage.setItem('plume:font', String(size));
    },
    destroy() {
      view.destroy();
      undoManager.destroy();
    },
  };
}

export function loadFontSize(): FontSize {
  const raw = Number(localStorage.getItem('plume:font'));
  return Number.isFinite(raw) && raw >= 12 && raw <= 22 ? raw : 15.5;
}
