// A stand-in for the parts of the `vscode` module that the extension uses.
// Tests control it through `state` and read back what the extension did.

import fs from "node:fs";
import path from "node:path";

const disposable = () => ({ dispose() {} });

export const env = {
  clipboard: { async writeText(text) { state.clipboard = text; } },
};

export const state = {
  /** Settings below `dropkick.` */
  settings: {},
  /** Those of them that the project sets, and not the user */
  projectSettings: {},
  documents: [],
  activeDocument: undefined,
  folder: undefined,
  commands: {},
  providers: {},
  listeners: {},
  /** File path -> diagnostics */
  diagnostics: new Map(),
  debugStarts: [],
  output: [],
  errors: [],
  /** Answers of the user to input boxes, in order */
  inputs: [],
  prompts: [],
};

export function openDocument(fsPath, text, isDirty = false) {
  const lines = text.split("\n");
  const document = {
    uri: Uri.file(fsPath),
    languageId: "dropkick",
    isDirty,
    lineCount: lines.length,
    lineAt: (i) => ({ text: lines[i] }),
    getText: (range) =>
      range ? lines[range.start.line].slice(range.start.character, range.end.character) : text,
    /** Like VS Code, look for a match of `regex` that includes the position. */
    getWordRangeAtPosition: ({ line, character }, regex) => {
      const word = Array.from(lines[line].matchAll(new RegExp(regex, "g"))).find(
        (match) => match.index <= character && character <= match.index + match[0].length,
      );
      return word && new Range(line, word.index, line, word.index + word[0].length);
    },
    save: async () => true,
  };
  state.documents = [...state.documents.filter((d) => d.uri.fsPath !== fsPath), document];
  return document;
}

/** Change the text of a document, and tell the extension about it. */
export function editDocument(fsPath, text) {
  const document = openDocument(fsPath, text, true);
  state.listeners.change({ document, contentChanges: [{ text }] });
  return document;
}

export function closeDocument(fsPath) {
  const document = state.documents.find((d) => d.uri.fsPath === fsPath);
  state.documents = state.documents.filter((d) => d !== document);
  state.listeners.close(document);
}

export class EventEmitter {
  handlers = new Set();
  event = (handler) => {
    this.handlers.add(handler);
    return { dispose: () => this.handlers.delete(handler) };
  };
  fire(value) {
    this.handlers.forEach((handler) => handler(value));
  }
  dispose() {
    this.handlers.clear();
  }
}

export const Uri = { file: (fsPath) => ({ scheme: "file", fsPath: process.platform === "win32" ? path.normalize(fsPath) : fsPath }) };
export class RelativePattern {
  constructor(base, pattern) {
    Object.assign(this, { base, pattern });
  }
}
export class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}
export class Diagnostic {
  constructor(range, message, severity) {
    Object.assign(this, { range, message, severity });
  }
}
export class CodeLens {
  constructor(range, command) {
    Object.assign(this, { range, command });
  }
}
export class Position {
  constructor(line, character) {
    Object.assign(this, { line, character });
  }
}
export class Location {
  constructor(uri, range) {
    Object.assign(this, { uri, range });
  }
}
export class Hover {
  constructor(contents, range) {
    Object.assign(this, { contents, range });
  }
}
export class MarkdownString {
  value = "";
  appendText(text) { this.value += text; return this; }
  appendMarkdown(text) {
    this.value += text;
    return this;
  }
}
export class DocumentSymbol {}
export class DebugAdapterInlineImplementation {
  constructor(implementation) {
    this.implementation = implementation;
  }
}

export const SymbolKind = {};
export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2 };
export const StatusBarAlignment = { Left: 1 };
export const ConfigurationTarget = { Global: 1, Workspace: 2 };

const listen = (name) => (handler) => {
  state.listeners[name] = handler;
  return disposable();
};
const provide = (name) => (_selector, provider) => {
  state.providers[name] = provider;
  return disposable();
};

const folderOf = () => state.folder && { uri: Uri.file(state.folder) };
export const workspace = {
  onDidGrantWorkspaceTrust:()=>({dispose(){}}),
  get textDocuments() {
    return state.documents;
  },
  get workspaceFolders() {
    return state.folder ? [folderOf()] : undefined;
  },
  getWorkspaceFolder: folderOf,
  getConfiguration: () => ({
    get: (key, fallback) => state.projectSettings[key] ?? state.settings[key] ?? fallback,
    inspect: (key) => ({ globalValue: state.settings[key], workspaceValue: state.projectSettings[key] }),
  }),
  /** Finds all files, because the extension only asks for source files. */
  findFiles: async ({ base }) =>
    fs
      .readdirSync(base, { recursive: true })
      .filter((name) => /\.(asm|s|lib|inc)$/.test(name))
      .map((name) => Uri.file(path.join(base, name))),
  onDidOpenTextDocument: listen("open"),
  onDidChangeTextDocument: listen("change"),
  onDidSaveTextDocument: listen("save"),
  onDidCloseTextDocument: listen("close"),
  onDidChangeConfiguration: listen("configuration"),
};
export class ThemeColor { constructor(id) { this.id = id; } }
export const window = {
  onDidChangeVisibleTextEditors: listen("visibleEditors"),
  visibleTextEditors: [],
  get activeTextEditor() {
    return state.activeDocument && { document: state.activeDocument,setDecorations(){} };
  },
  withProgress:(_,work)=>work({report(){}},{isCancellationRequested:false,onCancellationRequested:()=>({dispose(){}})}),
  createOutputChannel: () => ({
    appendLine: (line) => state.output.push(line),
    show() {},
    dispose() {},
  }),
  createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
  onDidChangeActiveTextEditor: listen("activeEditor"),
  showErrorMessage: async (message) => void state.errors.push(message),
  showWarningMessage: async (message) => void state.errors.push(message),
  showInformationMessage: async () => undefined,
  showInputBox: async ({ title }) => {
    state.prompts.push(title);
    return state.inputs.shift();
  },
  setStatusBarMessage: disposable,
};
export const languages = {
  createDiagnosticCollection: () => ({
    clear: () => state.diagnostics.clear(),
    set: (uri, items) => state.diagnostics.set(uri.fsPath, items),
    dispose() {},
  }),
  registerDocumentSymbolProvider: provide("symbols"),
  registerDefinitionProvider: provide("definition"),
  registerReferenceProvider: provide("references"),
  registerCompletionItemProvider: provide("completion"),
  registerSignatureHelpProvider: provide("signature"),
  registerDocumentSemanticTokensProvider: provide("semantic"),
  registerRenameProvider: provide("rename"),
  registerCodeActionsProvider: provide("fixes"),
  registerInlayHintsProvider: provide("inlays"),
  registerHoverProvider: provide("hover"),
  registerCodeLensProvider: provide("codeLens"),
};
export const debug = {
  onDidChangeActiveDebugSession: listen("activeSession"),
  registerDebugAdapterTrackerFactory: () => ({dispose(){}}),
  registerDebugConfigurationProvider: provide("debugConfiguration"),
  registerDebugAdapterDescriptorFactory: provide("debugAdapter"),
  startDebugging: async (_folder, configuration) => void state.debugStarts.push(configuration),
};
export const commands = {
  registerCommand: (name, handler) => {
    state.commands[name] = handler;
    return disposable();
  },
};

export class SemanticTokensLegend {
  constructor(tokenTypes, tokenModifiers) { Object.assign(this, {tokenTypes, tokenModifiers}); }
}
export class SemanticTokens { constructor(data) { this.data = data; } }

export const CodeActionKind = { QuickFix: "quickfix" };

export const CompletionItemKind = { Constant: 20, Function: 2, Keyword: 13, Text: 0 };
export class CompletionItem {
  constructor(label, kind) { Object.assign(this, { label, kind }); }
}
export class SignatureHelp {}
export class SignatureInformation {
  constructor(label, documentation) { Object.assign(this, { label, documentation }); }
}
export class ParameterInformation { constructor(label) { this.label = label; } }
export class SnippetString {}
export class WorkspaceEdit {
  changes = [];
  replace(uri, range, text) { this.changes.push({ uri, range, text }); }
}
export class CodeAction {
  constructor(title, kind) { Object.assign(this, { title, kind }); }
}
export class InlayHint {
  constructor(position, label) { Object.assign(this, { position, label }); }
}

export const ViewColumn = { One: 1, Beside: -2 };
export const TextEdit = { replace: (range, newText) => ({ range, newText }) };
export class DocumentLink {
  constructor(range, target) { Object.assign(this, { range, target }); }
}

export const TestRunProfileKind = { Run: 1, Debug:2 };
export class TestMessage {
  constructor(message) {
    this.message = message;
  }
}
function collection(parent) {
  const values = new Map();
  values.replace = items => {
    values.clear();
    items.forEach(item => {
      item.parent = parent;
      values.set(item.id, item);
    });
  };
  return values;
}
export const tests = {
  createTestController: () => ({
    ...disposable(),
    items: collection(),
    results: [],
    createTestItem(id, label, uri) {
      const item = { id, label, uri };
      item.children = collection(item);
      return item;
    },
    createRunProfile(name, kind, handler) {
      this.run = handler;
    },
    createTestRun() {
      const log = status => (item, message) => this.results.push({ status, item, message });
      return {
        started: log("started"), passed: log("passed"), failed: log("failed"),
        errored: log("errored"), skipped: log("skipped"), end: log("end"),
      };
    },
  }),
};
workspace.createFileSystemWatcher = () => ({
  ...disposable(), onDidCreate: disposable, onDidChange: disposable, onDidDelete: disposable,
});
window.createTextEditorDecorationType = disposable;
window.registerTreeDataProvider=undefined;
languages.getDiagnostics=()=>[];
languages.onDidChangeDiagnostics=disposable;
export class TreeItem {}
export const TreeItemCollapsibleState={};
window.onDidChangeTextEditorSelection=disposable;

export const ProgressLocation={Notification:15};

export class FileCoverage {}
export class StatementCoverage {}

export class Selection extends Range {
  constructor(anchor, active) {
    super(anchor.line, anchor.character, active.line, active.character);
    Object.assign(this, { anchor, active });
  }
}
export class TestRunRequest {
  constructor(include) { this.include = include; }
}
export class CancellationTokenSource {
  emitter = new EventEmitter();
  token = { isCancellationRequested: false, onCancellationRequested: this.emitter.event };
  cancel() {
    this.token.isCancellationRequested = true;
    this.emitter.fire();
  }
  dispose() { this.emitter.dispose(); }
}
