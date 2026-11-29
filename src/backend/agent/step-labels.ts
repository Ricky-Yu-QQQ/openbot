import { homedir } from "node:os";
import { basename } from "node:path";
import { isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { redactText } from "@openbot/logging";
import {
  bridgedToolArguments,
  bridgedToolName,
  getArray,
  getRecord,
  getString,
  isRecord,
  parseRecordValue,
  type ThreadItem,
} from "../protocol";

const QUOTE_LIMIT = 48;
const SHELL_WRAPPER = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+['"]?/u;
const PREFIX_WORDS = new Set(["sudo", "time", "nice", "command", "exec", "env", "nohup", "timeout", "&"]);
const SETUP_PROGRAMS = new Set(["cd", "export", "set", "source", "set-location", "sl", "push-location", "pushd"]);
const READ_PROGRAMS = new Set(["cat", "head", "tail", "less", "more", "bat", "sed", "awk", "jq", "wc", "file", "stat"]);
const LIST_PROGRAMS = new Set(["ls", "find", "fd", "tree", "mdfind", "locate"]);
const SEARCH_PROGRAMS = new Set(["rg", "grep", "ag", "ack", "git-grep"]);
const PROCESS_PROGRAMS = new Set(["ps", "top", "htop", "lsof", "pgrep", "vm_stat", "iostat", "uptime", "pmset"]);

export function isGrokXSearch(item: ThreadItem): boolean {
  const args = parseRecordValue(item.arguments);
  return getString(args, "variant") === "XSearch" || /^x[\s_]search\b/iu.test(getString(item, "name") ?? "");
}

export function isGrokWebSearch(item: ThreadItem): boolean {
  const args = parseRecordValue(item.arguments);
  return getString(args, "variant") === "WebSearch" || /^web[\s_]search\b/iu.test(getString(item, "name") ?? "");
}

export function stepLabel(item: ThreadItem): string | null {
  const actions = codexActionLabel(item);
  if (actions) return actions;
  const webAction = webActionLabel(item);
  if (webAction) return webAction;
  const name = (getString(item, "name") ?? "").toLowerCase();
  const args = parseRecordValue(item.arguments);
  const query = getString(item, "query") ?? getString(item, "pattern");
  const path = getString(item, "path") ?? getString(args, "target_file") ?? getString(args, "path");
  if (path && (name === "read" || name === "read_file" || getString(args, "variant") === "ReadFile"))
    return sourceText("status.agent.fileReading", { name: fileName(path) });
  if (query && (name === "grep" || name === "glob"))
    return sourceText("status.agent.textSearching", { query: quote(query) });
  const command = shellCommand(item);
  return command ? commandLabel(command) : null;
}

function stripWrappingQuotes(value: string | null): string | null {
  if (!value) return null;
  const stripped = value
    .trim()
    .replace(/^['"]|['"]$/gu, "")
    .trim();
  return stripped || null;
}

function webActionLabel(item: ThreadItem): string | null {
  const type = item.type.toLowerCase();
  const rawName = getString(item, "name") ?? "";
  const name = rawName.toLowerCase();
  const args = parseRecordValue(item.arguments);

  if (isGrokXSearch(item)) {
    const result = getRecord(item, "result");
    const resultInput = parseRecordValue(result?.input);
    const titleQuery = /^x search:\s*(.+)$/iu.exec(rawName)?.[1]?.trim() || null;
    const query =
      getString(args, "query") ??
      getString(resultInput, "query") ??
      getString(resultInput, "username") ??
      getString(resultInput, "handle") ??
      getString(result, "query") ??
      titleQuery;
    return query?.trim() ? sourceText("status.agent.xSearching", { query: quote(query) }) : null;
  }

  if (type === "websearch" || name === "websearch" || isGrokWebSearch(item)) {
    const action = getRecord(item, "action") ?? getRecord(getRecord(item, "result"), "action");
    const actionType = (getString(action, "type") ?? "").toLowerCase();
    if (actionType === "openpage" || actionType === "open_page") {
      const pageUrl = getString(action, "url") ?? getString(item, "url") ?? getString(item, "query");
      const host = pageUrl ? urlHost(pageUrl) : null;
      if (host) return sourceText("status.agent.urlFetching", { host });
    }
    if (actionType === "findinpage" || actionType === "find_in_page") {
      const pattern = getString(action, "pattern") ?? stripWrappingQuotes(getString(item, "query"));
      if (pattern) return sourceText("status.agent.textSearching", { query: quote(pattern) });
    }
    const titleQuery = /^web search:\s*(.+)$/iu.exec(rawName)?.[1]?.trim() || null;
    const actionQueries = getArray(action, "queries").find(
      (entry): entry is string => isString(entry) && entry.trim() !== "",
    );
    const query =
      (getString(action, "query")?.trim() || null) ??
      actionQueries ??
      (getString(item, "query")?.trim() || null) ??
      (getString(args, "query")?.trim() || null) ??
      titleQuery;
    if (query) {
      const queryHost = urlHost(query);
      return queryHost
        ? sourceText("status.agent.urlFetching", { host: queryHost })
        : sourceText("status.agent.webSearching", { query: quote(query) });
    }
    const resultRecord = getArray(item, "results").find(isRecord);
    if (resultRecord) {
      const resultUrl = getString(resultRecord, "url");
      const domain = getString(resultRecord, "domain");
      const host = (resultUrl ? urlHost(resultUrl) : null) ?? (domain ? urlHost(`https://${domain}`) : null);
      if (host) return sourceText("status.agent.urlFetching", { host });
    }
    return null;
  }

  const searched = webSearchQuery(item);
  if (searched) return sourceText("status.agent.webSearching", { query: quote(searched) });

  const isFetchTool =
    name === "web_fetch" ||
    name === "webfetch" ||
    getString(item, "toolKind") === "fetch" ||
    getString(args, "variant") === "WebFetch" ||
    rawName.startsWith("Fetch: ");
  const url =
    getString(item, "url") ??
    (isFetchTool
      ? (getString(args, "url") ?? (rawName.startsWith("Fetch: ") ? rawName.slice("Fetch: ".length).trim() : null))
      : null);
  const host = url ? urlHost(url) : null;
  return host ? sourceText("status.agent.urlFetching", { host }) : null;
}

function webSearchQuery(item: ThreadItem): string | null {
  const isOpenBotSearch =
    bridgedToolName(item) === "openbot.web_search" ||
    getString(item, "tool") === "web_search" ||
    /^(?:mcp__)?openbot__web_search$/iu.test(getString(item, "name") ?? "");
  if (!isOpenBotSearch) return null;
  return getString(bridgedToolArguments(item), "query");
}

function codexActionLabel(item: ThreadItem): string | null {
  if (item.type !== "commandExecution") return null;
  const action = getArray(item, "commandActions").find(isRecord);
  if (!action) return null;
  const path = getString(action, "path");
  switch (action.type) {
    case "read": {
      const name = getString(action, "name") ?? path;
      return name ? sourceText("status.agent.fileReading", { name: fileName(name) }) : null;
    }
    case "listFiles":
      return path
        ? sourceText("status.agent.filesListing", { path: shownPath(path) })
        : sourceText("status.agent.filesLooking");
    case "search": {
      const query = getString(action, "query");
      return query ? sourceText("status.agent.textSearching", { query: quote(query) }) : null;
    }
    default:
      return null;
  }
}

function shellCommand(item: ThreadItem): string | null {
  const command = getString(item, "command");
  if (command) return command;
  if (getString(item, "toolKind") !== "execute") return null;
  const input = getRecord(item, "arguments");
  const value = input?.command ?? input?.cmd;
  if (isString(value)) return value;
  return Array.isArray(value) && value.every(isString) ? value.join(" ") : null;
}

function commandLabel(line: string): string | null {
  const command = line.trim().replace(SHELL_WRAPPER, "");
  for (const part of command.split(/&&|\|\||;|\n/u)) {
    const words = (part.split("|")[0] ?? "").match(/(?:'[^']*'|"[^"]*"|\S)+/gu) ?? [];
    while (words.length > 0 && (PREFIX_WORDS.has(words[0] ?? "") || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0] ?? "")))
      words.shift();
    const first = words[0] ?? "";
    if (/^\$[\w:]+(?:=|$)/u.test(first) || first.startsWith("{")) continue;
    const program = basename(first.replace(/['"]/gu, ""));
    if (!program || SETUP_PROGRAMS.has(program.toLowerCase())) continue;
    return programLabel(program, words.slice(1));
  }
  return null;
}

function programLabel(program: string, args: string[]): string {
  if (program === "du") return sourceText("status.agent.folderSizesMeasuring");
  if (program === "df") return sourceText("status.agent.diskSpaceChecking");
  if (PROCESS_PROGRAMS.has(program)) return sourceText("status.agent.processesChecking");
  if (SEARCH_PROGRAMS.has(program)) return sourceText("status.agent.filesSearchingText");
  if (LIST_PROGRAMS.has(program)) {
    const path = args.find((arg) => !arg.startsWith("-"));
    return path && program !== "find"
      ? sourceText("status.agent.filesListing", { path: shownPath(path) })
      : sourceText("status.agent.filesLooking");
  }
  if (READ_PROGRAMS.has(program)) {
    const path = args.filter((arg) => !arg.startsWith("-") && /[./]/u.test(arg)).at(-1);
    return path
      ? sourceText("status.agent.fileReading", { name: fileName(path) })
      : sourceText("status.agent.filesReading");
  }
  if (program === "git") {
    const sub = args.find((arg) => !arg.startsWith("-"));
    return sub && ["status", "log", "diff", "show", "blame", "branch"].includes(sub)
      ? sourceText("status.agent.gitChecking")
      : sourceText("status.agent.commandRunning", { program: "git" });
  }
  if (program === "curl" || program === "wget") {
    const host = args.map(urlHost).find(isString);
    return host
      ? sourceText("status.agent.urlFetching", { host })
      : sourceText("status.agent.commandRunning", { program });
  }
  return sourceText("status.agent.commandRunning", { program: quote(program) });
}

export function urlHost(value: string): string | null {
  try {
    const url = new URL(value.replace(/^['"]|['"]$/gu, ""));
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
}

function fileName(path: string): string {
  return quote(basename(path.replace(/^['"]|['"]$/gu, "")) || path);
}

function shownPath(path: string): string {
  const home = homedir();
  const clean = path.replace(/^['"]|['"]$/gu, "");
  return quote(clean === home ? "~" : clean.startsWith(`${home}/`) ? `~${clean.slice(home.length)}` : clean);
}

function quote(value: string): string {
  const redacted = redactText(value.trim());
  return redacted.length > QUOTE_LIMIT ? `${redacted.slice(0, QUOTE_LIMIT - 1)}…` : redacted;
}
