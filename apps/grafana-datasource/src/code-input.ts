import React from "react";
import { autocompletion, pickedCompletion, type CompletionSource } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { defaultHighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";

const h = React.createElement;

// Highlighting is deliberately recovery-oriented: even an unfinished string or
// malformed query should color correctly while the compiler reports the error.
const bayouLanguage = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match(/^"(?:[^"\\]|\\.)*(?:"|$)/)) return "string";
    if (stream.match(/^(?:\$\{[^}\n]*\}?|\$[A-Za-z_][\w]*|\[\[[^\n]*?\]\])/)) return "variableName.special";
    if (stream.match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhdw]?\b/)) return "number";
    if (stream.match(/^[a-zA-Z_]\w*/)) {
      if (/^(namespace|metric|derived|let|select|by|in|not|top|bottom|at|every|range|offset|legend|sampling|formula|analysis|current|all|auto|off|peak|latest|threshold|objective|identity)$/.test(stream.current())) return "keyword";
      return /^\s*\(/.test(stream.string.slice(stream.pos)) ? "variableName.function" : "variableName";
    }
    stream.next();
    return /[=+*/@-]/.test(stream.current()) ? "operator" : "punctuation";
  },
});

const editorTheme = EditorView.theme({
  "&": { border: "1px solid rgba(170,170,190,.35)", borderRadius: "4px", minWidth: "0", fontSize: "13px" },
  ".cm-scroller": { minHeight: "125px", maxHeight: "420px", overflow: "auto" },
  ".cm-content": { fontFamily: "monospace", caretColor: "currentColor" },
  ".cm-gutters": { backgroundColor: "transparent", color: "inherit" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "rgba(170,170,190,.14)" },
  ".cm-tooltip": { backgroundColor: "var(--background-primary, Canvas)", color: "var(--text-primary, CanvasText)" },
});

type CodeInputProps = {
  source: string;
  diagnostics: readonly Diagnostic[];
  onEdit(source: string): void;
  onApply(): void;
  complete: CompletionSource;
  completionContext: object;
};

export function BayouCodeInput(props: CodeInputProps) {
  const container = React.useRef<HTMLDivElement | null>(null);
  const editor = React.useRef<EditorView | null>(null);
  const live = React.useRef(props);
  const previousSource = React.useRef(props.source);
  live.current = props;
  React.useEffect(() => {
    if (!container.current) return;
    const view = new EditorView({
      parent: container.current,
      state: EditorState.create({ doc: live.current.source, extensions: [
        bayouLanguage, syntaxHighlighting(defaultHighlightStyle), editorTheme,
        lineNumbers(), highlightActiveLine(), lintGutter(), history(),
        EditorView.contentAttributes.of({ "aria-label": "BayouQL", spellcheck: "false", autocapitalize: "off", autocorrect: "off" }),
        autocompletion({ override: [context => {
          // Don't let a pending request block completion for the next prefix.
          context.addEventListener("abort", () => {}, { onDocChange: true });
          return live.current.complete(context);
        }], maxRenderedOptions: 24, activateOnTyping: true }),
        EditorState.transactionFilter.of(transaction => {
          const picked = transaction.annotation(pickedCompletion);
          if (!picked || !transaction.docChanged || !transaction.newDoc.eq(transaction.startState.doc)) return transaction;
          // An identical pick still moves the cursor and closes completion,
          // but must not map lint marks through a replacement.
          return { selection: transaction.selection, effects: transaction.effects, scrollIntoView: transaction.scrollIntoView,
            annotations: pickedCompletion.of(picked), userEvent: transaction.annotation(Transaction.userEvent) };
        }),
        keymap.of([{ key: "Mod-Enter", run: () => { live.current.onApply(); return true; } }, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.state.doc.eq(update.startState.doc)
            && !update.transactions.some(transaction => transaction.annotation(Transaction.userEvent) === "bayouql.sync")) {
            live.current.onEdit(update.state.doc.toString());
          }
        }),
      ] }),
    });
    editor.current = view;
    return () => { editor.current = null; view.destroy(); };
  }, []);
  React.useEffect(() => {
    const view = editor.current;
    if (!view || props.source === view.state.doc.toString()) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: props.source }, userEvent: "bayouql.sync" });
  }, [props.source]);
  React.useLayoutEffect(() => {
    const view = editor.current;
    const localEdit = props.source !== previousSource.current && view?.state.doc.toString() === props.source;
    previousSource.current = props.source;
    // CodeMirror already updates completion after typing. The React echo can
    // change the draft's variable context without invalidating that new prefix.
    // A selection transaction resets CodeMirror's outstanding queries without
    // moving the cursor. Closing the tooltip alone leaves the source busy.
    if (view && !localEdit) view.dispatch({ selection: view.state.selection });
  }, [props.source, props.completionContext]);
  React.useEffect(() => {
    const view = editor.current;
    if (view) view.dispatch(setDiagnostics(view.state, props.diagnostics));
  }, [props.diagnostics]);
  return h("div", { ref: container });
}
