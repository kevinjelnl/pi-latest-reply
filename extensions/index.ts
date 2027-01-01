import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Key, Markdown, matchesKey, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { copyToClipboard, getMarkdownTheme } from "@earendil-works/pi-coding-agent";

type Turn = { prompt: string; reply: string };
let turns: Turn[] = [];
let pendingPrompt: string | undefined;
let activeTurn = -1;

function loadBindings(): Record<string, string[]> {
  try {
    const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    const config = JSON.parse(readFileSync(join(dir, "keybindings.json"), "utf8"));
    return Object.fromEntries(
      Object.entries(config)
        .filter(([name]) => name.startsWith("pi.latestReply."))
        .map(([name, value]) => {
          const keys = Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : typeof value === "string" ? [value] : [];
          return [name, keys];
        })
        .filter(([, keys]) => keys.length > 0),
    ) as Record<string, string[]>;
  } catch {
    return {};
  }
}

const bindings = loadBindings();

function loadLayout(): { width: string | number; maxHeight: string | number; topOffset: number } {
  try {
    const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    const layout = settings.piLatestReply;
    return {
      width: typeof layout?.width === "string" || typeof layout?.width === "number" ? layout.width : "92%",
      maxHeight: typeof layout?.maxHeight === "string" || typeof layout?.maxHeight === "number" ? layout.maxHeight : "88%",
      topOffset: typeof layout?.topOffset === "number" ? layout.topOffset : 2,
    };
  } catch {
    return { width: "92%", maxHeight: "88%", topOffset: 2 };
  }
}

const layout = loadLayout();
const keysFor = (name: string, fallback: string[]) => bindings[name] ?? fallback;
const matchesBinding = (data: string, name: string, fallback: string[]) =>
  keysFor(name, fallback).some((key) => matchesKey(data, key));

function textOf(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function addMessage(message: any): void {
  if (!message || typeof message !== "object" || (message.role !== "user" && message.role !== "assistant")) return;
  const text = textOf(message);
  if (message.role === "user") {
    pendingPrompt = text || "(No text user prompt)";
    activeTurn = -1;
  } else if (text && message.role === "assistant") {
    if (pendingPrompt !== undefined) {
      turns.push({ prompt: pendingPrompt, reply: text });
      activeTurn = turns.length - 1;
      pendingPrompt = undefined;
    } else if (activeTurn >= 0) {
      turns[activeTurn].reply = text;
    }
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function wordSpan(text: string, query: string): [number, number] | undefined {
  const value = query.trim();
  if (!value) return undefined;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|[^\\p{L}\\p{N}_])(${escaped})(?=$|[^\\p{L}\\p{N}_])`, "iu").exec(text);
  return match?.index === undefined ? undefined : [match.index + match[0].length - value.length, match.index + match[0].length];
}

function wordIncludes(text: string, query: string): boolean {
  return wordSpan(text, query) !== undefined;
}

class ReplyViewer {
  private offset = 0;
  private markdown: any;
  private status = "";
  private searchMode = false;
  private searchQuery = "";
  private searchMatches: number[] = [];

  constructor(
    private readonly turns: Turn[],
    private index: number,
    private readonly theme: any,
    private readonly borderColor: string,
    private readonly done: () => void,
    private readonly onCopy: (text: string, index: number, prompt: boolean) => void,
  ) {
    this.markdown = new Markdown(this.currentText(), 0, 0, getMarkdownTheme());
  }

  private prompt = false;

  private currentText(): string {
    return this.prompt ? this.turns[this.index].prompt || "(No user prompt recorded)" : this.turns[this.index].reply;
  }

  setStatus(status: string): void {
    this.status = status;
  }

  private select(index: number): void {
    this.index = Math.max(0, Math.min(this.turns.length - 1, index));
    this.offset = 0;
    this.searchMode = false;
    this.searchQuery = "";
    this.searchMatches = [];
    this.status = "";
    this.markdown = new Markdown(this.currentText(), 0, 0, getMarkdownTheme());
  }

  private latest(): void {
    this.select(this.turns.length - 1);
  }

  private togglePrompt(): void {
    this.prompt = !this.prompt;
    this.offset = 0;
    this.searchMode = false;
    this.searchQuery = "";
    this.searchMatches = [];
    this.status = "";
    this.markdown = new Markdown(this.currentText(), 0, 0, getMarkdownTheme());
  }

  private nextMatch(direction: number): void {
    if (!this.searchMatches.length) {
      this.status = this.searchQuery ? `No matches for: ${this.searchQuery}` : "Search is empty";
      return;
    }
    const current = this.searchMatches.findIndex((line) => line > this.offset);
    const position = current < 0 ? (direction > 0 ? 0 : this.searchMatches.length - 1) : current;
    const index = direction > 0 ? position : (position - 1 + this.searchMatches.length) % this.searchMatches.length;
    this.offset = this.searchMatches[index];
    this.status = `Search: ${this.searchQuery}  (${index + 1}/${this.searchMatches.length})`;
  }

  handleInput(data: string): void {
    if (this.searchMode) {
      if (matchesKey(data, Key.escape) || matchesKey(data, "escape") || data === "\x1b") {
        this.searchMode = false;
        this.searchQuery = "";
        this.searchMatches = [];
        this.status = "";
      } else if (matchesKey(data, Key.enter)) {
        this.searchMode = false;
        this.nextMatch(1);
      } else if (matchesKey(data, Key.backspace)) {
        this.searchQuery = this.searchQuery.slice(0, -1);
      } else if (data.length === 1 && data.charCodeAt(0) >= 32 && this.searchQuery.length < 100) {
        this.searchQuery += data;
      }
      return;
    }

    if (matchesBinding(data, "pi.latestReply.search", ["/"])) {
      this.searchMode = true;
      this.searchQuery = "";
      this.status = "Search: ";
      return;
    }
    if (matchesBinding(data, "pi.latestReply.searchNext", ["n"])) {
      this.nextMatch(1);
      return;
    }
    if (matchesBinding(data, "pi.latestReply.searchPrevious", ["shift+n"])) {
      this.nextMatch(-1);
      return;
    }

    if (matchesKey(data, Key.escape) || matchesKey(data, "escape") || data === "\x1b") {
      if (this.searchQuery) {
        this.searchMode = false;
        this.searchQuery = "";
        this.searchMatches = [];
        this.status = "";
        return;
      }
      this.done();
      return;
    }
    if (matchesBinding(data, "pi.latestReply.close", ["q"]) || matchesBinding(data, "pi.latestReply.open", ["alt+v"])) {
      this.done();
      return;
    }

    if (matchesBinding(data, "pi.latestReply.copy", ["ctrl+c"])) {
      this.onCopy(this.turns[this.index].reply, this.index, this.prompt);
      return;
    }
    if (matchesBinding(data, "pi.latestReply.prompt", ["p"])) this.togglePrompt();
    else if (matchesBinding(data, "pi.latestReply.latest", ["shift+l"])) this.latest();
    else if (matchesBinding(data, "pi.latestReply.previous", ["h"])) this.select(this.index - 1);
    else if (matchesBinding(data, "pi.latestReply.next", ["l"])) this.select(this.index + 1);
    else if (data === "g") this.offset = 0;
    else if (data === "G") this.offset = Number.MAX_SAFE_INTEGER;
    else if (matchesKey(data, Key.up) || data === "k") this.offset--;
    else if (matchesKey(data, Key.down) || data === "j") this.offset++;
    else if (matchesKey(data, Key.ctrl("u")) || matchesKey(data, "pageUp")) this.offset -= 12;
    else if (matchesKey(data, Key.ctrl("d")) || matchesKey(data, "pageDown")) this.offset += 12;
  }

  render(width: number): string[] {
    const contentWidth = Math.max(10, width - 4);
    const rendered = this.markdown.render(contentWidth);
    const terminalRows = process.stdout.rows || 24;
    const configuredHeight = typeof layout.maxHeight === "number"
      ? layout.maxHeight
      : layout.maxHeight.endsWith("%")
        ? terminalRows * Number.parseFloat(layout.maxHeight) / 100
        : Number.parseFloat(layout.maxHeight);
    const pageSize = Math.max(6, Math.min(48, Math.floor(configuredHeight) - 5));
    const maxOffset = Math.max(0, rendered.length - pageSize);
    this.offset = Math.max(0, Math.min(this.offset, maxOffset));
    this.searchMatches = this.searchQuery
      ? rendered.map((line, index) => wordIncludes(stripAnsi(line), this.searchQuery) ? index : -1).filter((index) => index >= 0)
      : [];

    const border = (line: string) => this.theme.fg(this.borderColor, line);
    const panel = (line: string) => `\x1b[48;5;0m${line}\x1b[49m`;
    const body = (line: string, row = -1) => {
      let content = truncateToWidth(line, contentWidth);
      if (this.searchQuery) {
            const span = wordSpan(stripAnsi(content), this.searchQuery);
        if (span) {
          const before = sliceByColumn(content, 0, span[0], true);
          const match = sliceByColumn(content, span[0], span[1] - span[0], true);
          const after = sliceByColumn(content, span[1], contentWidth, true);
          const style = row === this.offset ? "selectedBg" : "searchMatchBg";
          content = before + this.theme.bg(style, match) + after;
        }
      }
      return panel(border("│") + " " + content + " ".repeat(Math.max(0, contentWidth - visibleWidth(content))) + " " + border("│"));
    };
    const top = panel(border("╭" + "━".repeat(Math.max(0, width - 2)) + "╮"));
    const bottom = panel(border("╰" + "━".repeat(Math.max(0, width - 2)) + "╯"));
    const title = this.searchMode
      ? this.theme.fg("accent", `Search: ${this.searchQuery}_  [Enter] find  [Esc] cancel`)
      : this.theme.fg("accent", `${this.prompt ? "Prompt" : "Reply"} ${this.index + 1}/${this.turns.length}`);
    const divider = body(this.theme.fg(this.borderColor, "─".repeat(contentWidth)));
    const shortcuts = `  [${keysFor("pi.latestReply.previous", ["h"])[0]}/${keysFor("pi.latestReply.next", ["l"])[0]}] prev/next  [${keysFor("pi.latestReply.latest", ["shift+l"])[0]}] latest  [${keysFor("pi.latestReply.prompt", ["p"])[0]}] prompt/reply  [/] search  [n/N] matches  [j/k] move  [${keysFor("pi.latestReply.close", ["q"])[0]}] close`;
    const footerText = this.status || `${this.offset + 1}-${Math.min(this.offset + pageSize, rendered.length)} / ${rendered.length}  •  [${keysFor("pi.latestReply.copy", ["ctrl+c"])[0]}] copy  •  close and use /copy`;
    const footer = body(this.theme.fg(this.status ? "warning" : "dim", footerText));

    return [
      top,
      body(title + this.theme.fg("dim", shortcuts)),
      divider,
      ...rendered.slice(this.offset, this.offset + pageSize).map((line, index) => body(line, this.offset + index)),
      footer,
      bottom,
    ];
  }

  invalidate(): void {}
}

export default function (pi: any) {
  pi.on("session_start", (_event: any, ctx: any) => {
    turns = [];
    pendingPrompt = undefined;
    activeTurn = -1;
    for (const entry of ctx.sessionManager.getBranch()) addMessage(entry?.message);
  });
  pi.on("message_end", (event: any) => addMessage(event?.message));

  const showLatest = async (ctx: any) => {
    if (!turns.length) {
      for (const entry of ctx.sessionManager.getBranch()) addMessage(entry?.message);
    }
    if (!turns.length) {
      ctx.ui.notify("No assistant response yet", "warning");
      return;
    }

    const borderColor = pi.getThinkingLevel?.() === "off"
      ? "dim"
      : `thinking${String(pi.getThinkingLevel?.() ?? "medium")[0].toUpperCase()}${String(pi.getThinkingLevel?.() ?? "medium").slice(1)}`;

    await ctx.ui.custom(
      (tui: any, theme: any, _keybindings: any, done: () => void) => {
        let viewer: ReplyViewer;
        viewer = new ReplyViewer(
          turns,
          turns.length - 1,
          theme,
          borderColor,
          done,
          async (text: string, index: number, prompt: boolean) => {
            if (prompt) {
              viewer.setStatus("Copy is only enabled for replies");
              tui.requestRender();
              return;
            }
            if (index !== turns.length - 1) {
              viewer.setStatus("Copy is only enabled for the latest reply");
              tui.requestRender();
              return;
            }
            try {
              await copyToClipboard(text);
              viewer.setStatus("Latest reply copied");
            } catch (error: any) {
              viewer.setStatus(`Copy failed: ${error?.message || "clipboard unavailable"}`);
            }
            tui.requestRender();
          },
        );
        return {
          render: (width: number) => viewer.render(width),
          handleInput: (data: string) => {
            viewer.handleInput(data);
            tui.requestRender();
          },
          invalidate: () => viewer.invalidate(),
        };
      },
      {
        overlay: true,
        overlayOptions: { width: layout.width, maxHeight: layout.maxHeight, anchor: "top-center", offsetY: layout.topOffset, margin: 0 },
      },
    );
  };

  for (const shortcut of keysFor("pi.latestReply.open", ["alt+v"])) {
    pi.registerShortcut(shortcut, {
      description: "Open latest assistant response (toggle)",
      handler: showLatest,
    });
  }
  pi.registerCommand("latest-reply", {
    description: "Open the latest assistant response",
    handler: async (_args: string, ctx: any) => showLatest(ctx),
  });
}
