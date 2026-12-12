"use client";

import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  hoverTooltip,
  type ViewUpdate,
} from "@codemirror/view";
import {
  LRLanguage,
  LanguageSupport,
  HighlightStyle,
  syntaxHighlighting,
  bracketMatching,
  indentOnInput,
} from "@codemirror/language";
import {
  autocompletion,
  completionKeymap,
  closeBrackets,
  closeBracketsKeymap,
  snippetCompletion,
  snippet,
  type CompletionContext,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { parser } from "@gorules/lezer-zen";
import { styleTags, tags } from "@lezer/highlight";
import { Check, ChevronRight, Circle, Expand, Minimize, Search, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  activeFunction,
  completionSpan,
  callbackFields,
  nearestField,
  expressionReferences,
  friendlyZenMessage,
  functionParameters,
  functionSnippet,
  readableSignature,
  zenReference,
  ZEN_REFERENCE_URL,
  type ZenReferenceEntry,
} from "@/lib/zen/language";
import { referenceExample } from "@/lib/zen/examples";
import type { PayloadPath } from "@/lib/ui/payload-paths";
import type { ZenDiagnostic } from "./api";
import type { ExpressionReadout } from "./path-field";
import { FieldPicker } from "./field-picker";
import { ZenExpressionResult } from "./zen-expression-result";
import { useEditorFeedback } from "./use-editor-feedback";

const language = new LanguageSupport(
  LRLanguage.define({
    parser: parser.configure({ props: [styleTags({
      "MethodExpression/PropertyName": tags.function(tags.propertyName),
    })] }),
    languageData: {
      closeBrackets: { brackets: ["(", "[", "{", "'", '"', "`"] },
      wordChars: "$",
    },
  }),
);
const theme = EditorView.theme(
  {
    "&": {
      backgroundColor: "var(--surface-inset)",
      color: "var(--foreground)",
      fontSize: "13px",
      height: "100%",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono, monospace)",
      overflow: "auto",
      lineHeight: "1.6",
    },
    ".cm-content": {
      padding: "6px 0",
      caretColor: "var(--foreground)",
    },
    ".cm-line": { padding: "0 12px" },
    ".cm-gutters": {
      backgroundColor: "var(--surface-inset)",
      color: "var(--muted-foreground)",
      border: "none",
      minWidth: "30px",
    },
    ".cm-activeLine, .cm-activeLineGutter": {
      backgroundColor: "var(--control)",
    },
    "&.cm-focused": { outline: "2px solid var(--ring)", outlineOffset: "-2px" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection":
      { backgroundColor: "var(--accent)" },
    ".cm-tooltip": {
      border: "1px solid var(--border)",
      backgroundColor: "var(--popover)",
      color: "var(--popover-foreground)",
      maxWidth: "min(480px, 85vw)",
      fontFamily: "var(--font-sans)",
      fontSize: "12px",
      borderRadius: "var(--radius)",
      boxShadow: "0 2px 8px var(--panel-shadow)",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected=true]": {
      backgroundColor: "var(--accent)",
      color: "var(--accent-foreground)",
    },
    ".cm-completionLabel": { fontFamily: "var(--font-mono, monospace)" },
    ".cm-completionDetail": { color: "var(--muted-foreground)" },
    ".cm-completionInfo": {
      whiteSpace: "pre-wrap",
      padding: "8px",
      overflowWrap: "anywhere",
    },
    ".cm-matchingBracket": { backgroundColor: "var(--accent)", color: "inherit" },
    // Incomplete brackets are normal while typing, not authoritative errors.
    ".cm-nonmatchingBracket": { backgroundColor: "transparent", color: "var(--muted-foreground)" },
    ".zen-token-field": { color: "var(--foreground)" },
    ".zen-token-function, .zen-token-callback, .zen-token-keyword": { color: "var(--syntax-key)" },
    ".zen-token-string": { color: "var(--syntax-string)" },
    ".zen-token-literal": { color: "var(--syntax-literal)" },
    ".zen-token-operator, .zen-token-comment": { color: "var(--muted-foreground)" },
    ".cm-diagnostic-error": { borderLeftColor: "var(--destructive)" },
    ".cm-lintRange-error, .cm-lintRange-warning": { backgroundImage: "none", textDecoration: "underline wavy", textUnderlineOffset: "4px" },
    ".cm-lintRange-error": { textDecorationColor: "var(--destructive)" },
    ".cm-lintRange-warning": { textDecorationColor: "var(--status-warn)" },
  },
  { dark: true },
);
const colors = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [tags.variableName, tags.propertyName], class: "zen-token-field" },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], class: "zen-token-function" },
    { tag: tags.self, class: "zen-token-callback" },
    { tag: tags.keyword, class: "zen-token-keyword" },
    { tag: tags.string, class: "zen-token-string" },
    { tag: [tags.number, tags.bool, tags.null], class: "zen-token-literal" },
    { tag: tags.operator, class: "zen-token-operator" },
    { tag: tags.comment, class: "zen-token-comment" },
  ]),
);

export type ExpressionField = PayloadPath & {
  presence?: string;
  observed?: boolean;
};
export function ZenExpressionEditor(props: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  fields: readonly ExpressionField[];
  /** Paged discovery can include paths beyond the autocomplete budget. */
  insertFields?: readonly PayloadPath[];
  diagnostics: readonly ZenDiagnostic[];
  checking: boolean;
  validationError?: string | null;
  context: string;
  /** Example and row-context identity; presentation must not retain another example's output. */
  feedbackKey: object | string;
  expected: "number" | "string" | "boolean" | "array";
  evaluation?: ExpressionReadout | null;
  /** Advisory runtime failure for the actively inspected example. */
  runtimeError?: string | null;
  hasExample?: boolean;
  onTest: () => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef(props);
  const [expanded, setExpanded] = useState(false);
  const [referenceTab, setReferenceTab] = useState<
    "fields" | "functions" | "syntax"
  >("fields");
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState(0);
  const [selectedFunction, setSelectedFunction] =
    useState<ZenReferenceEntry | null>(null);
  const feedback = useEditorFeedback({
    source: props.value,
    checking: props.checking,
    evaluation: props.evaluation,
    contextKey: props.feedbackKey,
  });
  useEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    if (!mount.current) return;
    function completions(context: CompletionContext) {
      const source = context.state.doc.toString();
      const token = completionSpan(source, context.pos);
      const node = parser.parse(source).resolveInner(context.pos, -1);
      if (["String", "LineComment", "BlockComment"].includes(node.name))
        return null;
      if (!context.explicit && !token.text) return null;
      const callback = token.text.startsWith("#.");
      const method = !callback && token.text.startsWith(".");
      const fields: readonly ExpressionField[] = callback ? callbackFields(source, context.pos, latest.current.fields) : latest.current.fields;
      return {
        from: method ? token.from + 1 : token.from,
        to: token.to,
        options: [
          ...(!method
            ? fields.map((field) => ({
                label: field.path,
                type: "property",
                detail: field.kind,
                info: `${field.preview}${field.presence ? ` · ${field.presence}` : ""}`,
                boost: 5,
              }))
            : []),
          ...(callback ? [] : zenReference)
            .filter((entry) => Boolean(entry.methodFor) === method)
            .map((entry) => {
              const option = {
                label: entry.label,
                type: entry.type,
                detail: entry.detail.replaceAll("`", ""),
                info: entry.info,
              };
              return source.slice(token.to).trimStart().startsWith("(")
                ? option
                : snippetCompletion(functionSnippet(entry), option);
            }),
          ...(!method && !callback
            ? ["and", "or", "not", "in", "true", "false", "null"].map(
                (label) => ({ label, type: "keyword" }),
              )
            : []),
        ],
        validFor: /^[\w.$#]*$/,
      };
    }
    const instance = new EditorView({
      parent: mount.current,
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          language,
          theme,
          colors,
          lineNumbers(),
          highlightActiveLine(),
          history(),
          bracketMatching(),
          indentOnInput(),
          closeBrackets(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            id: props.id,
            "aria-label": props.label,
            "aria-describedby": `${props.id}-status`,
            spellcheck: "false",
          }),
          autocompletion({ override: [completions] }),
          hoverTooltip((editor, position) => {
            const word = editor.state.wordAt(position);
            if (!word) return null;
            const name = editor.state.sliceDoc(word.from, word.to);
            const method =
              editor.state.sliceDoc(Math.max(0, word.from - 1), word.from) ===
              ".";
            const entry = zenReference.find(
              (entry) =>
                entry.label === name && Boolean(entry.methodFor) === method,
            );
            const token = completionSpan(editor.state.doc.toString(), word.to);
            const hoverFields = token.text.startsWith("#.")
              ? callbackFields(editor.state.doc.toString(), word.to, latest.current.fields)
              : latest.current.fields;
            const field: ExpressionField | undefined = hoverFields.find(
              (field) =>
                field.path === token.text,
            );
            if (!entry && !field) return null;
            return {
              pos: word.from,
              end: word.to,
              above: true,
              create: () => {
                const dom = document.createElement("div");
                dom.style.cssText =
                  "padding:10px;white-space:pre-wrap;overflow-wrap:anywhere";
                dom.textContent = entry
                  ? `${readableSignature(entry)}\n${entry.info}`
                  : `${field!.path} · ${field!.kind}\n${field!.preview}${field!.presence ? ` · ${field!.presence}` : ""}`;
                return { dom };
              },
            };
          }),
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                latest.current.onTest();
                return true;
              },
            },
            ...completionKeymap,
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((update: ViewUpdate) => {
            if (update.docChanged)
              latest.current.onChange(update.state.doc.toString());
            if (update.selectionSet || update.docChanged)
              setCursor(update.state.selection.main.head);
          }),
        ],
      }),
    });
    view.current = instance;
    return () => {
      instance.destroy();
      view.current = null;
    };
  }, [props.id, props.label]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (editor.state.doc.toString() !== props.value)
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: props.value },
      });
    const diagnostics: Diagnostic[] = (feedback.pending ? [] : props.diagnostics).map((d) => ({
      from: Math.min(d.start, props.value.length),
      to: Math.min(Math.max(d.start, d.end), props.value.length),
      severity: "error",
      message: friendlyZenMessage(d.message, props.value),
    }));
    // A sample does not define a schema. Only annotate missing references when
    // actual evaluation failed, and never turn those observations into syntax errors.
    if (!feedback.pending && props.runtimeError && props.hasExample && !diagnostics.length) {
      for (const ref of expressionReferences(props.value)) {
        if (
          props.fields.some(
            (field) =>
              field.observed !== false &&
              (field.path === ref.path ||
                field.path.startsWith(`${ref.path}.`)),
          )
        )
          continue;
        const suggestion = nearestField(ref.path, props.fields);
        diagnostics.push({
          from: ref.from,
          to: ref.to,
          severity: "warning",
          message: `${ref.path} was not observed in the selected example.`,
          actions: suggestion
            ? [
                {
                  name: `Use ${suggestion}`,
                  apply: (editor, from, to) =>
                    editor.dispatch({
                      changes: { from, to, insert: suggestion },
                    }),
                },
              ]
            : undefined,
        });
      }
    }
    editor.dispatch(setDiagnostics(editor.state, diagnostics));
  }, [
    props.value,
    props.diagnostics,
    props.runtimeError,
    props.fields,
    props.hasExample,
    feedback.pending,
  ]);

  function insert(text: string, isSnippet = false) {
    const editor = view.current;
    if (!editor) return;
    const { from, to } = editor.state.selection.main;
    if (isSnippet) snippet(text)(editor, null, from, to);
    else
      editor.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        scrollIntoView: true,
      });
    editor.focus();
  }
  const parameter = activeFunction(props.value, cursor);
  const currentFunction = parameter?.entry;
  const query = search.toLowerCase();
  const entries = zenReference.filter((entry) =>
    `${entry.label} ${entry.info} ${entry.methodFor ?? ""}`
      .toLowerCase()
      .includes(query),
  );
  const fields = props.fields
    .filter((field) => field.path.toLowerCase().includes(query))
    .slice(0, 40);
  const absent =
    !feedback.pending && props.runtimeError && props.hasExample
      ? expressionReferences(props.value).filter(
          (ref) =>
            !props.fields.some(
              (field) =>
                field.observed !== false &&
                (field.path === ref.path ||
                  field.path.startsWith(`${ref.path}.`)),
            ),
        )
      : [];
  const syntax = feedback.pending
    ? "Updating"
    : props.validationError
      ? "Syntax check unavailable"
      : props.diagnostics.length
        ? "Syntax needs attention"
        : props.value.trim()
          ? "Syntax valid"
          : "Write an expression";
  return (
    <section
      className={`grid min-w-0 gap-3 ${expanded ? "col-span-full" : ""}`}
      aria-label={props.label}
      data-editor-expanded={expanded}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={props.id} className="mr-auto text-xs font-medium">
          {props.label}
        </label>
        {props.insertFields?.length ? <FieldPicker insert paths={props.insertFields} selected={[]} onChoose={path => insert(path)} /> : null}
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={expanded}
          aria-controls={`${props.id}-viewport`}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize /> : <Expand />}
          <span className="max-sm:sr-only">{expanded ? "Collapse editor" : "Expand editor"}</span>
        </Button>
      </div>
      <div className="min-w-0 overflow-hidden rounded-md border bg-surface-inset">
        <div className="text-muted-foreground flex flex-wrap justify-between gap-2 border-b bg-surface-raised px-3 py-2 text-xs">
          <span>Zen expression</span>
          <span>{props.context}</span>
        </div>
        <div
          ref={mount}
          id={`${props.id}-viewport`}
          className={expanded ? "h-72" : "h-14"}
        />
        <div className="flex h-9 min-w-0 items-center justify-between gap-3 border-t px-3 text-xs" aria-label="Parameter help">
          <code className="text-muted-foreground min-w-0 truncate" title={currentFunction ? readableSignature(currentFunction) : undefined}>
            {currentFunction ? readableSignature(currentFunction) : "Fields, functions, and # callbacks"}
          </code>
          <span className="text-muted-foreground shrink-0 text-[11px]">
            {parameter ? `${parameter.argument + 1}: ${functionParameters(parameter.entry)[parameter.argument]?.name ?? "argument"}` : "Ctrl + Space"}
          </span>
        </div>
        <div
          id={`${props.id}-status`}
          className="text-muted-foreground flex h-9 items-center justify-between gap-2 border-t px-3 text-xs"
        >
          <span className="flex shrink-0 items-center gap-2" role="status">
            {feedback.pending ? <Circle className="size-3" aria-hidden="true" /> : props.validationError || props.diagnostics.length ? <TriangleAlert className="text-status-warn size-3" aria-hidden="true" /> : props.value.trim() ? <Check className="size-3" aria-hidden="true" /> : <Circle className="size-3" aria-hidden="true" />}
            {syntax}
          </span>
          <div className="flex min-w-0 flex-1 items-center" aria-label="Expression diagnostics">
          {!feedback.pending && props.diagnostics[0] ? (
            <Button
              variant="ghost" size="xs"
              className="text-destructive min-w-0 justify-start px-0"
              title={props.diagnostics.map((d) => friendlyZenMessage(d.message, props.value)).join("\n")}
              onClick={() => {
                const editor = view.current;
                const diagnostic = props.diagnostics[0];
                if (!editor || !diagnostic) return;
                editor.dispatch({ selection: {
                  anchor: Math.min(diagnostic.start, props.value.length),
                  head: Math.min(diagnostic.end, props.value.length),
                }, scrollIntoView: true });
                editor.focus();
              }}
            >
              <span className="truncate">{friendlyZenMessage(props.diagnostics[0].message, props.value)}</span>
              {props.diagnostics.length > 1 ? <span className="shrink-0">+{props.diagnostics.length - 1}</span> : null}
            </Button>
          ) : !feedback.pending && props.validationError ? (
            <span className="text-status-warn truncate" title={props.validationError}>{props.validationError}</span>
          ) : absent.length ? (
            <span className="text-status-warn truncate" title={`Not observed in this example: ${absent.map((ref) => ref.path).join(", ")}. Check another example or supply an explicit fallback.`}>
              Not observed: {absent.map((ref) => ref.path).join(", ")}
            </span>
          ) : null}
          </div>
          <span className="shrink-0">Requires {props.expected}</span>
        </div>
        <ZenExpressionResult
          expanded={expanded}
          evaluation={feedback.evaluation}
          pending={feedback.pending}
          expected={props.expected}
          hasExample={props.hasExample}
          hasExpression={Boolean(props.value.trim())}
        />
      </div>
      <div className="text-muted-foreground flex flex-wrap justify-between gap-2 text-xs">
        <span>Ctrl + Space: suggestions · Ctrl/⌘ + Enter: test</span>
        <a
          href={ZEN_REFERENCE_URL}
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          Zen reference
        </a>
      </div>
      <Collapsible className="min-w-0 rounded-lg bg-surface-raised">
        <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="w-full justify-start text-xs" />}>
          <ChevronRight className="size-3.5" /> Language reference
        </CollapsibleTrigger>
        <CollapsibleContent className="grid gap-3 border-t p-3">
        <div
          className="flex flex-wrap items-center gap-1"
          aria-label="Expression assistance"
        >
          {(["fields", "functions", "syntax"] as const).map((tab) => (
            <Button
              key={tab}
              size="xs"
              variant={referenceTab === tab ? "secondary" : "ghost"}
              onClick={() => {
                setReferenceTab(tab);
                setSearch("");
              }}
            >
              {tab === "fields"
                ? "Fields"
                : tab === "functions"
                  ? "Functions & methods"
                  : "Syntax & starters"}
            </Button>
          ))}
        </div>
        {referenceTab !== "syntax" ? (
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5 size-3.5" />
            <Input
              className="pl-8"
              aria-label={`Search ${referenceTab}`}
              placeholder={`Search ${referenceTab}`}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        ) : null}
        {selectedFunction ? (
          <div className="grid gap-2 rounded-md border bg-surface-inset p-3 text-xs">
            <code className="break-words">{readableSignature(selectedFunction)}</code>
            <p className="text-muted-foreground">{selectedFunction.info}</p>
            {referenceExample(selectedFunction) ? <code className="text-muted-foreground break-all">Example: {referenceExample(selectedFunction)}</code> : null}
          </div>
        ) : null}
        <div
          className="grid max-h-56 gap-1 overflow-auto"
          aria-label="Expression reference results"
        >
          {referenceTab === "fields" ? (
            fields.length ? (
              fields.map((field) => (
                <Button
                  key={field.path}
                  variant="ghost"
                  size="sm"
                  className="h-auto justify-start py-2 text-left"
                  onClick={() => insert(field.path)}
                >
                  <span className="grid min-w-0 gap-1">
                    <code className="break-all whitespace-normal">
                      {field.path}
                    </code>
                    <span className="text-muted-foreground whitespace-normal text-xs">
                      {field.kind} · {field.preview}
                      {field.presence ? ` · ${field.presence}` : ""}
                    </span>
                  </span>
                </Button>
              ))
            ) : (
              <p className="text-muted-foreground py-2 text-xs">
                {props.hasExample
                  ? "No fields match this search."
                  : "Attach test examples to discover fields. You can still write any known path."}
              </p>
            )
          ) : null}
          {referenceTab === "functions"
            ? entries.map((entry) => (
                <div
                  className="flex min-w-0 items-center gap-2 border-b py-2"
                  key={`${entry.methodFor}:${entry.label}`}
                >
                  <button
                    type="button"
                    className="grid min-w-0 flex-1 gap-1 text-left text-xs"
                    onClick={() => setSelectedFunction(entry)}
                  >
                    <code className="break-all">
                      {entry.methodFor ? "date." : ""}
                      {entry.label}
                    </code>
                    <span className="text-muted-foreground">{entry.info}</span>
                  </button>
                  <Button
                    variant="outline"
                    size="xs"
                    aria-label={`Insert ${entry.methodFor ? "date." : ""}${entry.label}`}
                    onClick={() => {
                      setSelectedFunction(entry);
                      insert(
                        entry.methodFor
                          ? `d(\${date}).${functionSnippet(entry)}`
                          : functionSnippet(entry),
                        true,
                      );
                    }}
                  >
                    Insert
                  </Button>
                </div>
              ))
            : null}
          {referenceTab === "syntax" ? (
            <>
              <p className="text-muted-foreground text-xs">
                Arithmetic, comparisons, and/or/not, ranges, conditionals,
                objects, arrays, and # callbacks are supported.
              </p>
              {[
                ["Conditional value", "${condition} ? ${value} : ${fallback}"],
                ["Explicit missing-value fallback", "${field} ?? ${fallback}"],
                ["Array transform", "map(${items}, #.${field})"],
                ["Convert milliseconds to seconds", "${duration_ms} / 1000"],
                ["Match a category", '${field} == "${value}"'],
              ].map(([label, text]) => (
                <Button
                  key={label}
                  variant="ghost"
                  size="sm"
                  className="justify-start"
                  onClick={() => insert(text!, true)}
                >
                  {label}
                </Button>
              ))}
            </>
          ) : null}
        </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
