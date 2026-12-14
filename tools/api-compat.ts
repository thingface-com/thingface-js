// The comparison behind `npm run api` (F1 T14.7, decision of 16/10): the v1 API is frozen (scope §7.5, §13.2, §15.2,
// D21). A declaration file is cut into items, one per exported declaration and one per member of each exported
// interface and class, each with its text, comments out and whitespace collapsed; the frozen one (api/v1.d.ts) against
// the build's (dist/v1.d.ts):
//   - an item of the frozen file gone, or its text changed, breaks the v1 (a parameter, a type, a member, an
//     `extends`); so does a union narrowed;
//   - a new item passes (a new export, a new member, a new overload of `on`), and so does a union widened (a new close
//     reason, a new error code: the page already takes a code it does not know, `E<number>`);
//   - but a new member of an interface the page hands to the lib must be optional: a required one breaks the page that
//     builds it. The interface is the page's to build wherever it reaches the lib: a parameter of an exported function
//     or method (ConnectOptions), and from there a member, an inline object, a generic (`Readonly<X>`), a union
//     (`X | null`), an alias, an `extends`, what a callback the page gives returns; the argument of a callback the lib
//     calls is the lib's (an Update), and gains a required member compatibly.
// The text of a string literal is kept as it is (a value of a constant, a member of a union).
// A meaning changed under the same text is not seen here: that is the review's, and the tests'.

export interface Item {
  key: string;
  text: string;
}

/** Each string literal of `s` out, as \u0000<n>\u0000, so the whitespace and the brackets inside it stay as they are. */
function hideStrings(s: string): { text: string; strings: string[] } {
  const strings: string[] = [];
  let text = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += s[j] === "\\" ? 2 : 1;
      strings.push(s.slice(i, j + 1));
      text += `\u0000${strings.length - 1}\u0000`;
      i = j + 1;
    } else {
      text += c;
      i++;
    }
  }
  return { text, strings };
}
const showStrings = (text: string, strings: string[]): string =>
  text.replace(/\u0000(\d+)\u0000/g, (_, n: string) => strings[Number(n)] as string);

const squash = (raw: string): string => {
  const { text, strings } = hideStrings(raw);
  return showStrings(squashBare(text), strings);
};
const squashBare = (s: string): string =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([([{<]) /g, "$1")
    .replace(/ ([)\]}>,;])/g, "$1")
    .replace(/\{([^ ])/g, "{ $1")
    .replace(/([^ ])\}/g, "$1 }");

/** Comments out, string literals kept. */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (src.startsWith("//", i)) {
      const j = src.indexOf("\n", i);
      i = j < 0 ? src.length : j;
    } else if (src.startsWith("/*", i)) {
      const j = src.indexOf("*/", i + 2);
      if (j < 0) throw new Error("comentário /* sem */");
      out += " ";
      i = j + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const indent = (l: string): number => l.length - l.trimStart().length;

/** The items of a .d.ts as tsc writes it: top-level declarations at column 0, members at 4 spaces. */
export function items(src: string): Item[] {
  const lines = stripComments(src.replaceAll("\r\n", "\n"))
    .split("\n")
    .filter((l) => l.trim() !== "");
  const stmts: string[][] = [];
  for (const l of lines) {
    if (indent(l) === 0 && !l.startsWith("}")) stmts.push([l]);
    else if (stmts.length === 0) throw new Error(`linha fora de uma declaração: ${l}`);
    else (stmts[stmts.length - 1] as string[]).push(l);
  }
  const out: Item[] = [];
  for (const st of stmts) {
    const head = st[0] as string;
    const box = /^export (?:declare )?(interface|class) ([\w$]+)[^{]*\{\s*$/.exec(head);
    if (box) {
      const name = box[2] as string;
      out.push({ key: name, text: squash(head.replace(/\{\s*$/, "")) });
      const body = st.slice(1, -1);
      const members: string[][] = [];
      for (const l of body) {
        if (indent(l) === 4 && !l.trimStart().startsWith("}")) members.push([l]);
        else if (members.length === 0) throw new Error(`membro que a conferência não entende em ${name}: ${l}`);
        else (members[members.length - 1] as string[]).push(l);
      }
      for (const m of members) {
        const text = squash(m.join("\n"));
        const nm = /^(?:readonly |static |get |set )*(#?[\w$]+|\[[^\]]+\])/.exec(text);
        if (!nm) throw new Error(`membro sem nome em ${name}: ${text}`);
        if (nm[1] === "#private") continue; // tsc's mark of private fields, not part of the API
        out.push({ key: `${name}.${nm[1] as string}`, text });
      }
      continue;
    }
    const text = squash(st.join("\n"));
    const decl = /^export (?:declare )?(?:type|function|const|let|var|enum|namespace|abstract class|class|interface) ([\w$]+)/.exec(text);
    out.push({ key: decl ? (decl[1] as string) : text, text });
  }
  return out;
}

const group = (list: Item[]): Map<string, string[]> => {
  const m = new Map<string, string[]>();
  for (const it of list) m.set(it.key, [...(m.get(it.key) ?? []), it.text]);
  return m;
};

/** The members of `export type X = A | B | C`, or null when it is not a union. */
function union(text: string): { head: string; members: string[] } | null {
  const m = /^(export (?:declare )?type [\w$]+(?:<[^=]*>)? = )(.*);$/.exec(text);
  if (!m) return null;
  // strings out (a "|" inside one is not a member's end), and the ">" of "=>" closes nothing
  const { text: body, strings } = hideStrings(m[2] as string);
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  let prev = "";
  for (const c of body) {
    if ("([{<".includes(c)) depth++;
    else if (")]}>".includes(c) && !(c === ">" && prev === "=")) depth--;
    prev = c;
    if (c === "|" && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  parts.push(cur.trim());
  if (depth !== 0) return null;
  return parts.length > 1 ? { head: m[1] as string, members: parts.map((x) => showStrings(x, strings)) } : null;
}

/** The index of the bracket that closes the one at `open`, in a text with its strings hidden. */
function closing(t: string, open: number): number {
  let depth = 0;
  let prev = "";
  for (let i = open; i < t.length; i++) {
    const c = t[i] as string;
    if ("([{<".includes(c)) depth++;
    else if (")]}>".includes(c) && !(c === ">" && prev === "=")) {
      depth--;
      if (depth === 0) return i;
    }
    prev = c;
  }
  return t.length;
}

/**
 * Each name a type text refers to, with who builds the value there: `true` when the page builds it and hands it to
 * the lib, `false` when the lib does. The parameters of a function type or of a method flip it; the rest (a member's
 * type, a generic, a union, the return of a function) keeps it. Names of parameters and members are not references.
 */
function refs(text: string, pageBuilds: boolean, emit: (name: string, pageBuilds: boolean) => void): void {
  const t = hideStrings(text).text;
  const walk = (from: number, to: number, pol: boolean): void => {
    let i = from;
    while (i < to) {
      const c = t[i] as string;
      if (/[A-Za-z_$]/.test(c)) {
        let j = i + 1;
        while (j < to && /[\w$]/.test(t[j] as string)) j++;
        const name = t.slice(i, j);
        const after = t.slice(j, to);
        if (/^\s*\??\s*:/.test(after)) {
          i = j; // a parameter's or a member's name
          continue;
        }
        if (/^\s*\??\s*</.test(after)) {
          // name<...>: a generic, whose arguments keep the side; or a method with type parameters, name<T>(...)
          const lt = t.indexOf("<", j);
          const gt = closing(t, lt);
          if (!/^\s*\(/.test(t.slice(gt + 1, to))) emit(name, pol);
          walk(lt + 1, gt, pol);
          i = gt + 1;
          continue;
        }
        if (!/^\s*\??\s*\(/.test(after)) emit(name, pol);
        i = j;
        continue;
      }
      if (c === "(") {
        const end = closing(t, i);
        const before = t.slice(from, i).trimEnd();
        // the parameters of a method or function (name(...), name?(...), name<T>(...)) or of a function type ((...) =>)
        const params = /(?:[\w$]|\?|>)$/.test(before) && !/=>$/.test(before) &&
          !/(?:^|[^\w$])(?:keyof|typeof|extends|readonly|infer|unique|is|as|in)$/.test(before);
        if (params || /^\s*=>/.test(t.slice(end + 1, to))) {
          walk(i + 1, end, !pol);
          i = end + 1;
          continue;
        }
      }
      i++;
    }
  };
  walk(0, t.length, pageBuilds);
}

/**
 * The interfaces the page builds and hands to the lib, wherever they reach it. Everything exported starts as the
 * lib's (the page gets it); from there, a parameter is the page's, the argument of a callback the lib's again, and an
 * interface reached as the page's has its members, its `extends` and its aliases followed the same way.
 */
function pageBuilt(list: Item[]): Set<string> {
  const top = new Map<string, string[]>();
  const members = new Map<string, string[]>();
  for (const it of list) {
    const dot = it.key.indexOf(".");
    if (dot > 0) {
      const box = it.key.slice(0, dot);
      members.set(box, [...(members.get(box) ?? []), it.text]);
    } else top.set(it.key, [...(top.get(it.key) ?? []), it.text]);
  }
  const seen = new Set<string>();
  const out = new Set<string>();
  const queue: [string, boolean][] = [...top.keys()].map((k) => [k, false]);
  while (queue.length > 0) {
    const [name, pol] = queue.shift() as [string, boolean];
    const id = `${pol ? "page" : "lib"}:${name}`;
    if (seen.has(id) || !top.has(name)) continue;
    seen.add(id);
    if (pol && members.has(name)) out.add(name);
    for (const text of [...(top.get(name) ?? []), ...(members.get(name) ?? [])]) {
      // the head of a declaration names itself: what follows its name (the generics, the extends, the alias)
      const head = /^export (?:declare )?(?:type|interface|class|abstract class) [\w$]+/.exec(text);
      refs(head ? text.slice(head[0].length) : text, pol, (n, p) => {
        if (top.has(n)) queue.push([n, p]);
      });
    }
  }
  return out;
}

export interface Verdict {
  /** What breaks the frozen v1. */
  breaks: string[];
  /** What was added, compatibly. */
  additions: string[];
}

export function compare(frozenSrc: string, builtSrc: string): Verdict {
  const frozenList = items(frozenSrc);
  const builtList = items(builtSrc);
  const frozen = group(frozenList);
  const built = group(builtList);
  const breaks: string[] = [];
  const additions: string[] = [];
  const widened = new Set<string>();
  for (const [key, texts] of frozen) {
    const now = built.get(key);
    if (!now) {
      for (const t of texts) breaks.push(`removido: ${key}\n    v1:    ${t}`);
      continue;
    }
    for (const t of texts) {
      if (now.includes(t)) continue;
      const a = union(t);
      const b = now.length === 1 ? union(now[0] as string) : null;
      if (a && b && a.head === b.head && a.members.every((x) => b.members.includes(x))) {
        widened.add(now[0] as string);
        const fresh = b.members.filter((x) => !a.members.includes(x));
        additions.push(fresh.length > 0 ? `união ampliada: ${key} += ${fresh.join(" | ")}` : `união reordenada: ${key}`);
        continue;
      }
      const fresh = now.filter((x) => !texts.includes(x));
      breaks.push(fresh.length === 0
        ? `removido: ${key} (uma das sobrecargas)\n    v1:    ${t}`
        : `mudou: ${key}\n    v1:    ${t}${fresh.length === 1 ? `\n    agora: ${fresh[0] as string}` : ""}`);
    }
  }
  const given = new Set([...pageBuilt(frozenList), ...pageBuilt(builtList)]);
  for (const [key, texts] of built) {
    const was = frozen.get(key) ?? [];
    for (const t of texts) {
      if (was.includes(t) || widened.has(t)) continue;
      const dot = key.indexOf(".");
      const box = dot > 0 ? key.slice(0, dot) : "";
      if (box && frozen.has(box) && given.has(box) && !/^(?:readonly )?[\w$]+\?/.test(t)) {
        breaks.push(`adição que quebra: ${key}\n    membro obrigatório novo em ${box}, que a página passa para a lib: ` +
          `tem de ser opcional\n    agora: ${t}`);
      } else if (was.length === 0 || texts.length > was.length) {
        additions.push(`${key}: ${t}`);
      }
    }
  }
  return { breaks, additions };
}
