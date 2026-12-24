#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_EXCEPTION = 'allow-root-test';
const MANUAL_BLOC_EXCEPTION = 'allow-manual-bloc-test';
const NOTHING_VALIDATED_EXIT_CODE = 2;
const PHASE = { tearDown: -1, initial: 0, unknown: 1, declaration: 2, setUpAll: 3, setUp: 4, test: 5 };
const HOOK_PHASES = {
  setUp: PHASE.setUp,
  setUpAll: PHASE.setUpAll,
  tearDown: PHASE.tearDown,
  tearDownAll: PHASE.tearDown,
  addTearDown: PHASE.tearDown,
};
const HOOKS = Object.keys(HOOK_PHASES).join('|');
const OWNERS = 'blocTest|testWidgets|test|group';
const MAX_PATHS = 2000;
// Limits the work for files in which helpers call each other many times.
const MAX_STEPS = 20_000;
// Members of Stream that subscribe to it. The remaining methods return another stream.
const STREAM_READERS = new Set([
  'any', 'contains', 'drain', 'elementAt', 'every', 'first', 'firstWhere', 'fold', 'forEach', 'isEmpty', 'join', 'last',
  'lastWhere', 'length', 'listen', 'pipe', 'reduce', 'single', 'singleWhere', 'toList', 'toSet',
]);
const STREAM_PROPERTIES = new Set(['hashCode', 'isBroadcast', 'runtimeType', 'toString']);

function normalizePath(path) {
  return path.split(sep).join('/');
}

function projectPath(value, projectRoot) {
  const absolute = isAbsolute(value) ? resolve(value) : resolve(projectRoot, value);
  const path = normalizePath(relative(projectRoot, absolute));
  if (!path || path === '..' || path.startsWith('../')) throw new Error(`Path is outside the project: ${value}`);
  return path;
}

function git(projectRoot, args) {
  const result = spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error((result.stderr || 'git command failed').trim());
  return result.stdout;
}

function gitPaths(projectRoot, args) {
  return git(projectRoot, args).split('\0').filter(Boolean).map(normalizePath);
}

function changedSince(projectRoot, ref) {
  // --relative keeps paths project-relative when the project is a subdirectory of the repository.
  return gitPaths(projectRoot, ['diff', '--name-only', '--relative', '--diff-filter=ACMR', '-z', ref, '--', '*.dart']);
}

export function changedDartFiles(projectRoot, { base } = {}) {
  let tracked;
  if (base) {
    if (base.startsWith('-')) throw new Error(`--base must be a Git ref: ${base}`);
    tracked = changedSince(projectRoot, git(projectRoot, ['merge-base', base, 'HEAD']).trim());
  } else {
    try {
      tracked = changedSince(projectRoot, 'HEAD');
    } catch (error) {
      if (!/unknown revision|ambiguous argument|bad revision/i.test(error.message)) throw error;
      tracked = gitPaths(projectRoot, ['ls-files', '--cached', '-z', '--', '*.dart']);
    }
  }
  const untracked = gitPaths(projectRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', '*.dart']);
  return [...new Set([...tracked, ...untracked])].sort();
}

function packageName(pubspec) {
  return pubspec.match(/^name:[ \t]*(['"]?)([A-Za-z0-9_-]+)\1[ \t]*(?:[ \t]#.*)?$/m)?.[2] ?? null;
}

function hasDevDependency(pubspec, dependency) {
  const lines = pubspec.replaceAll('\r\n', '\n').split('\n');
  const escapedDependency = dependency.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let inDevDependencies = false;
  for (const line of lines) {
    if (/^dev_dependencies:\s*(?:#.*)?$/.test(line)) {
      inDevDependencies = true;
      continue;
    }
    if (inDevDependencies && /^\S/.test(line) && line.trim() && !/^\s*#/.test(line)) break;
    if (inDevDependencies && new RegExp(`^\\s+${escapedDependency}\\s*:`).test(line)) return true;
  }
  return false;
}

function importsFrom(source, testPath, projectRoot, projectName) {
  const imports = [];
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    const value = match[1];
    if (projectName && value.startsWith(`package:${projectName}/`)) {
      imports.push(`lib/${value.slice(projectName.length + 9)}`);
      continue;
    }
    if (value.startsWith('.')) {
      const resolved = projectPath(resolve(projectRoot, dirname(testPath), value), projectRoot);
      if (resolved.startsWith('lib/')) imports.push(resolved);
    }
  }
  return [...new Set(imports)];
}

function directive(source, name) {
  const pattern = new RegExp(`^\\s*//\\s*flutter-rules:\\s*${name}\\s+--\\s*(\\S.*)$`, 'm');
  const reason = source.match(pattern)?.[1]?.trim();
  return reason && reason.length >= 8 ? reason : null;
}

function expectedProductionPath(testPath) {
  const match = testPath.match(/^test\/(.+)_test\.dart$/);
  return match ? `lib/${match[1]}.dart` : null;
}

function expectedTestPath(productionPath) {
  const match = productionPath.match(/^lib\/(.+)\.dart$/);
  return match ? `test/${match[1]}_test.dart` : null;
}

// Files directly under lib/, such as main.dart, are app entry points that root tests may import.
function mirroredProductionImports(imports) {
  return imports.filter((path) => /^lib\/.+\//.test(path));
}

function bestExpectedPath(testPath, imports) {
  const basename = testPath.split('/').at(-1).replace(/_test\.dart$/, '.dart');
  const matching = imports.find((path) => path.endsWith(`/${basename}`));
  const primary = imports.find((path) => /^lib\/(?:features|core)\//.test(path));
  return expectedTestPath(matching ?? primary ?? imports[0]);
}

// Blanks comments and strings but keeps every position, so brackets can be matched safely.
function maskLiterals(source) {
  return source.replace(
    /\/\/.*|\/\*[\s\S]*?\*\/|'''[\s\S]*?'''|"""[\s\S]*?"""|\br'[^'\n]*'|\br"[^"\n]*"|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g,
    (literal) => literal.replace(/[^\n]/g, ' '),
  );
}

// Indexes a test file once: matching brackets, and the bracket that encloses each position.
function parseSource(source) {
  const code = maskLiterals(source);
  const pairs = new Map();
  const enclosing = new Int32Array(code.length);
  const open = [];
  for (let index = 0; index < code.length; index += 1) {
    if (')]}'.includes(code[index]) && open.length) {
      const start = open.pop();
      pairs.set(start, index);
      pairs.set(index, start);
    }
    enclosing[index] = open.at(-1) ?? -1;
    if ('([{'.includes(code[index])) open.push(index);
  }
  const hasPlainTest = /(^|[^A-Za-z])test\s*\(/m.test(code);
  const widgetOnly = /\btestWidgets\s*\(/.test(code) && !hasPlainTest;
  return { code, pairs, enclosing, hasPlainTest, widgetOnly, declarations: new Map(), statementEnds: new Map(), runs: new Map(), steps: 0 };
}

// Returns the code that ends at the position, without trailing whitespace. The length is
// limited because callers only look at the last few tokens.
function codeBefore(code, position) {
  let end = position;
  while (end > 0 && /\s/.test(code[end - 1])) end -= 1;
  return code.slice(Math.max(0, end - 300), end);
}

// Returns the [start, end] range in which a variable declared at the given position is visible.
function declarationScope({ code, pairs, enclosing }, position) {
  for (let start = enclosing[position]; start >= 0; start = enclosing[start]) {
    const end = pairs.get(start) ?? code.length;
    // A brace after "(" or "," starts named parameters, not a block.
    if (code[start] === '{' && !/[(,]$/.test(codeBefore(code, start))) return [start, end];
    if (code[start] !== '(') continue;
    // A parameter or loop variable is visible in the body that follows the parentheses.
    const body = code.slice(end + 1).match(/^\s*(?:async\*?|sync\*)?\s*\{/);
    if (body) return [start, pairs.get(end + body[0].length) ?? code.length];
    const statementEnd = code.indexOf(';', end);
    return [start, statementEnd < 0 ? code.length : statementEnd];
  }
  return [-1, code.length];
}

function declarationsOf(file, name) {
  if (!file.declarations.has(name)) {
    const pattern = new RegExp(String.raw`\b(?:(_?[A-Z]\w*)(?:<[^;=(){}]*>)?\??\s+(?:get\s+)?|(?:final|var|const|late|dynamic)\s+)${name}\b`, 'g');
    file.declarations.set(name, [...file.code.matchAll(pattern)].map((match) => {
      const index = match.index + match[0].length - name.length;
      return { type: match[1], index, scope: declarationScope(file, index) };
    }));
  }
  return file.declarations.get(name);
}

const EXPRESSION = String.raw`(?:(?:await|const|new)\s+)*([\w.]+)(?:<([^;(){}]*)>)?`;

// Finds the declaration of a name that is visible at the given position. The innermost
// scope wins, then the closest declaration before the position.
function visibleDeclaration(file, name, position) {
  return declarationsOf(file, name)
    .filter(({ scope: [start, end] }) => start < position && end > position)
    .sort((left, right) => right.scope[0] - left.scope[0]
      || (right.index < position) - (left.index < position)
      || right.index - left.index)[0];
}

// Finds the closest enclosing call of one of the named functions that starts after the limit.
function enclosingCall({ code, enclosing }, position, names, limit = -1) {
  const pattern = new RegExp(String.raw`\b(${names})\s*(?:<[^;(){}]*>)?$`);
  for (let start = enclosing[position]; start > limit; start = enclosing[start]) {
    const match = code[start] === '(' ? codeBefore(code, start).match(pattern) : null;
    if (match) return { name: match[1], start };
  }
  return null;
}

// Returns where the statement or argument that contains the position ends.
function statementEnd({ code, pairs, statementEnds }, position) {
  if (!statementEnds.has(position)) {
    let index = position;
    while (index < code.length && !/[;,)\]}]/.test(code[index])) {
      index = '([{'.includes(code[index]) ? (pairs.get(index) ?? code.length) + 1 : index + 1;
    }
    statementEnds.set(position, index);
  }
  return statementEnds.get(position);
}

// Reports whether the code at the position runs later than the group or file body around
// it, because it is inside a function that is not a group callback.
function isDeferred({ code, pairs, enclosing }, position) {
  let index = position;
  for (let open = enclosing[position]; ; open = enclosing[open]) {
    // Look for an arrow function in the current statement or argument.
    for (index -= 1; index > open && !/[;,{}]/.test(code[index]); index -= 1) {
      if (/[)\]]/.test(code[index])) index = pairs.get(index) ?? open;
      else if (code.startsWith('=>', index)) return true;
    }
    if (open < 0) return false;
    index = open;
    if (code[open] !== '{') continue;
    const head = codeBefore(code, open).match(/\)\s*(?:async\*?|sync\*)?$/);
    if (!head) continue;
    const parameters = pairs.get(code.lastIndexOf(')', open));
    const callee = codeBefore(code, parameters);
    if (/\bmain$/.test(callee)) return false;
    if (/\b(?:if|for|while|switch|catch)$/.test(callee)) continue;
    const call = enclosing[parameters];
    if (/[(,]$/.test(callee) && /\bgroup$/.test(codeBefore(code, call))) {
      // A group callback runs at once, as part of the body around the group.
      index = call;
      open = call;
      continue;
    }
    return true;
  }
}

// Lists the code that does not run where it is written: named functions, which run where
// they are used, and lazy variable initializers, which run when the variable is first read.
function containersOf(file) {
  if (!file.containers) {
    const { code, pairs, enclosing } = file;
    const functions = [...code.matchAll(/\b([a-z_]\w*)\s*(?:<[^;(){}]*>)?\s*\(/g)].flatMap((match) => {
      const [, name] = match;
      if (/^(?:if|for|while|switch|catch|main)$/.test(name)) return [];
      const parameters = match.index + match[0].length - 1;
      const close = pairs.get(parameters);
      const body = close && code.slice(close + 1, close + 40).match(/^\s*(?:async\*?|sync\*)?\s*(\{|=>)/);
      if (!body) return [];
      const start = close + body[0].length;
      const end = body[1] === '{' ? pairs.get(start) ?? code.length : statementEnd(file, start + 1);
      return [{ lazy: false, name, index: match.index, parameters, start, end, scope: declarationScope(file, match.index) }];
    });
    // Top-level variables and "late" variables with an initializer are lazy.
    const initializers = [...code.matchAll(/\b(\w+)\s*=(?![=>])/g)].flatMap(({ 1: name, index }) => {
      const isLate = /\blate\s+(?:final\s+)?(?:[\w<>?]+\s*(?:,\s*)?)*$/.test(`${codeBefore(code, index)} `);
      if (enclosing[index] !== -1 && !isLate) return [];
      const declaration = visibleDeclaration(file, name, index);
      if (declaration?.index !== index) return [];
      return [{ lazy: true, name, index, start: index, end: statementEnd(file, index), declaration }];
    });
    file.containers = [...functions, ...initializers];
  }
  return file.containers;
}

function containerAt(file, position) {
  return containersOf(file)
    .filter(({ start, end }) => start < position && end > position)
    .reduce((inner, container) => (inner && inner.start > container.start ? inner : container), null);
}

// Lists the places that use a container, following the scope in which its name is visible.
function usesOf(file, container) {
  const { name, index: own, start, end } = container;
  const sameName = containersOf(file).filter((other) => !other.lazy && other.name === name);
  return [...file.code.matchAll(new RegExp(String.raw`(?<![\w.])${name}\b(?!\s*=(?![=>]))`, 'g'))]
    .map(({ index }) => index)
    .filter((index) => index !== own && (index < start || index > end))
    .filter((index) => {
      const variable = visibleDeclaration(file, name, index);
      if (container.lazy) return variable === container.declaration;
      const visible = sameName
        .filter(({ index: other, scope }) => other !== index && scope[0] < index && scope[1] > index)
        .reduce((inner, other) => (inner && inner.scope[0] > other.scope[0] ? inner : other), null);
      const isShadowed = variable && variable.index !== own && variable.scope[0] > container.scope[0];
      return visible === container && !isShadowed;
    });
}

// Returns the call paths on which the code at the position runs. A path lists positions from
// the outermost caller to the code itself, such as [test callback, helper body].
function pathsTo(file, position) {
  const container = containerAt(file, position);
  if (!container) return [[position]];
  if (!container.paths) {
    if (container.visiting) return [];
    container.visiting = true;
    const paths = usesOf(file, container).flatMap((index) => pathsTo(file, index)).slice(0, MAX_PATHS);
    container.visiting = false;
    container.paths = container.lazy ? firstUses(file, container.declaration, paths) : paths;
  }
  return container.paths.length ? container.paths.map((path) => [...path, position]) : [[position]];
}

// Identifies the call of the function that declares a variable. Each call has its own
// variable; one that is declared outside of a named function exists once.
function invocationOf(file, declaration, path) {
  if (declaration.home === undefined) {
    declaration.home = containersOf(file)
      .filter(({ lazy, start, end }) => !lazy && start < declaration.index && end > declaration.index)
      .reduce((inner, container) => (inner && inner.start > container.start ? inner : container), null);
  }
  const { home } = declaration;
  const level = home ? path.findIndex((position) => position > home.start && position < home.end) : 0;
  return path.slice(0, Math.max(0, level)).join();
}

// Keeps the path that runs first for every call of the function that declares the variable.
function firstUses(file, declaration, paths) {
  const first = new Map();
  for (const path of paths) {
    const invocation = invocationOf(file, declaration, path);
    const current = first.get(invocation);
    if (!current || compareRuns(file, path, current) < 0) first.set(invocation, path);
  }
  return [...first.values()];
}

// Reads the "skip" argument of a test or group call: true, false, or null when it is not
// set. Strings are blank in the masked code, so a reason leaves an empty argument.
function skipArgument({ code, pairs }, open) {
  const end = pairs.get(open) ?? code.length;
  let start = open + 1;
  for (let index = start; index <= end; index += 1) {
    if (index < end && '([{'.includes(code[index])) index = pairs.get(index) ?? end;
    else if (index === end || code[index] === ',') {
      const value = code.slice(start, index).match(/^\s*skip\s*:([\s\S]*)$/)?.[1].trim();
      if (value !== undefined) return value === 'null' ? null : value === '' || value === 'true';
      start = index + 1;
    }
  }
  return null;
}

// Reports whether a test or group is skipped. The closest explicit setting wins, so a test
// with "skip: false" runs in a skipped group.
function isSkipped(file, path) {
  for (let level = path.length - 1; level >= 0; level -= 1) {
    const limit = level > 0 ? containerAt(file, path[level])?.start ?? -1 : -1;
    // The path ends at the opening parenthesis of the call itself.
    let call = level === path.length - 1 ? { start: path[level] } : enclosingCall(file, path[level], OWNERS, limit);
    for (; call; call = enclosingCall(file, call.start, OWNERS, limit)) {
      // In blocTest, "skip" is a number of states.
      const isBlocTest = /\bblocTest\s*(?:<[^;(){}]*>)?$/.test(codeBefore(file.code, call.start));
      const skip = isBlocTest ? null : skipArgument(file, call.start);
      if (skip !== null) return skip;
    }
  }
  return false;
}

// Lays out the run in the order of the test runner. Every test has a position, and every
// group has one where it is entered and one where it is left.
function timelineOf(file) {
  if (!file.timeline) {
    file.timeline = { entries: new Map(), tests: [], end: Infinity };
    const entries = [...file.code.matchAll(new RegExp(String.raw`\b(${OWNERS})\s*(?:<[^;(){}]*>)?\s*\(`, 'g'))]
      .flatMap(({ 0: call, 1: name, index }) => pathsTo(file, index + call.length - 1).map((path) => ({ name, path })))
      .sort((left, right) => comparePaths(left.path, right.path));
    let position = 0;
    const open = [];
    const leave = () => { open.pop().exit = position += 1; };
    for (const entry of entries) {
      const { name, path } = entry;
      while (open.length && !isInside(open.at(-1).call, open.at(-1).path, path)) leave();
      entry.enter = position += 1;
      entry.isSkipped = isSkipped(file, path);
      if (name !== 'group') continue;
      const start = path.at(-1);
      entry.call = { level: path.length - 1, start, end: file.pairs.get(start) ?? file.code.length };
      open.push(entry);
    }
    while (open.length) leave();
    file.timeline = {
      entries: new Map(entries.map((entry) => [entry.path.join(), entry])),
      tests: entries.filter(({ name, isSkipped: skipped }) => name !== 'group' && !skipped),
      end: position + 1,
    };
  }
  return file.timeline;
}

// Returns when the code on a path runs for the first time: at which position of the run, at
// which stage of a test, and how deep its group is nested.
function scheduleOf(file, run) {
  if (!run.schedule) {
    const { hook, owner, path, phase } = run;
    if (phase === PHASE.declaration) run.schedule = [-1];
    else if (phase === PHASE.unknown) run.schedule = [Infinity];
    else {
      const { entries, tests, end } = timelineOf(file);
      const entry = owner && entries.get([...path.slice(0, owner.level), owner.start].join());
      // addTearDown runs before the regular teardown of the test or setUpAll that calls it.
      const inSetUpAll = hook?.name === 'addTearDown'
        && callAround(file, [...path.slice(0, hook.level), hook.start], 'setUpAll|setUp|testWidgets|test')?.name === 'setUpAll';
      const name = inSetUpAll ? 'addTearDownAll' : hook?.name;
      const stage = ['setUpAll', 'setUp', undefined, 'addTearDown', 'tearDown', 'addTearDownAll', 'tearDownAll'].indexOf(name);
      let position;
      if (name?.endsWith('All')) {
        // These run once for the group, also when each of its tests is skipped.
        if (entry?.isSkipped) position = Infinity;
        else if (name === 'setUpAll') position = entry?.enter ?? 0;
        else position = entry?.exit ?? end;
      } else {
        position = tests.find((test) => !owner || test === entry || isInside(owner, path, test.path))?.enter ?? Infinity;
      }
      const depth = owner ? [owner.level, owner.start] : [-1, -1];
      // Setup runs from outer to inner groups, teardown from inner to outer.
      run.schedule = [position, stage, ...(stage > 2 ? depth.map((value) => -value) : depth)];
    }
  }
  return run.schedule;
}

function compareRuns(file, left, right) {
  const [first, second] = [runOf(file, left), runOf(file, right)];
  const [before, after] = [scheduleOf(file, first), scheduleOf(file, second)];
  const level = before.findIndex((value, index) => value !== after[index]);
  if (level >= 0) return before[level] - (after[level] ?? -1);
  // Teardown callbacks run in reverse order of registration.
  const isReversed = before[1] > 2 && first.hook.start !== second.hook.start;
  return isReversed ? comparePaths(right, left) : comparePaths(left, right);
}

function comparePaths(left, right) {
  const level = left.findIndex((position, index) => position !== right[index]);
  return level < 0 ? left.length - right.length : left[level] - (right[level] ?? -1);
}

// Reports whether the statement on one path finishes before the other path is reached.
function finishesBefore(file, path, other) {
  const level = path.findIndex((position, index) => position !== other[index]);
  return level >= 0 && level < other.length && statementEnd(file, path[level]) < other[level];
}

// Finds the innermost call of one of the named functions around the code on a path.
function callAround(file, path, names) {
  for (let level = path.length - 1; level >= 0; level -= 1) {
    const limit = level > 0 ? containerAt(file, path[level])?.start ?? -1 : -1;
    const call = enclosingCall(file, path[level], names, limit);
    if (call) return { ...call, level, end: file.pairs.get(call.start) ?? file.code.length };
  }
  return null;
}

// Describes when the code on a path runs: in which hook, in which test or group, and in
// which phase of the test run.
function runOf(file, path) {
  const key = path.join();
  if (!file.runs.has(key)) {
    const hook = callAround(file, path, HOOKS);
    const owner = callAround(file, hook ? [...path.slice(0, hook.level), hook.start] : path, OWNERS);
    const inTest = Boolean(owner) && owner.name !== 'group';
    let phase = PHASE.declaration;
    if (hook) phase = HOOK_PHASES[hook.name];
    else if (inTest) phase = PHASE.test;
    // A function that no test or hook visibly uses may run at any time.
    else if (isDeferred(file, path[0])) phase = PHASE.unknown;
    const unused = phase === PHASE.unknown ? containerAt(file, path[0]) : null;
    file.runs.set(key, { path, hook, owner, unused, phase });
  }
  return file.runs.get(key);
}

function isInside(call, callPath, path) {
  return !call || (callPath.slice(0, call.level).every((position, level) => position === path[level])
    && path[call.level] > call.start && path[call.level] < call.end);
}

// Lists the assignments to a declared variable, once for every path on which they run.
function assignmentsOf(file, name, declaration) {
  if (!declaration.assignments) {
    const offset = Math.max(0, declaration.scope[0]);
    const pattern = new RegExp(String.raw`(?<![\w.])${name}\s*=(?![=>])`, 'g');
    declaration.assignments = [...file.code.slice(offset, declaration.scope[1]).matchAll(pattern)]
      .map((match) => offset + match.index)
      .filter((index) => visibleDeclaration(file, name, index) === declaration)
      .flatMap((index) => {
        const lazy = containersOf(file).find((container) => container.lazy && container.index === index);
        if (lazy) {
          return pathsTo(file, index + 1).map((path) =>
            ({ index, path, phase: PHASE.initial, invocation: invocationOf(file, declaration, path) }));
        }
        return pathsTo(file, index).map((path) => ({ index, ...runOf(file, path) }));
      });
  }
  return declaration.assignments;
}

// Finds the assignment whose value a variable has when the code on the path reads it.
// Phases run in order: group bodies, setUpAll, setUp, then the test. Within a phase, inner
// groups run after outer ones, and callbacks run in the order of registration.
function reachingAssignment(file, name, declaration, path) {
  const read = runOf(file, path);
  const readPhase = [PHASE.tearDown, PHASE.unknown].includes(read.phase) ? PHASE.test : read.phase;
  const phaseOf = (write) => {
    if (write.phase === PHASE.initial) {
      return write.invocation === invocationOf(file, declaration, path) ? PHASE.initial : null;
    }
    const runsBefore = finishesBefore(file, write.path, path);
    const sameHook = write.hook && write.hook.start === read.hook?.start && isInside(write.hook, write.path, path);
    if (sameHook || (write.unused && write.unused === read.unused)) return runsBefore ? PHASE.test : null;
    if (write.phase === PHASE.tearDown || write.phase > readPhase) return null;
    if (write.phase === PHASE.unknown) return PHASE.unknown;
    // Group bodies run before every test, so only their setUp and test callbacks are limited
    // to the group.
    if (write.phase === PHASE.declaration) return runsBefore || readPhase > PHASE.declaration ? write.phase : null;
    if (!isInside(write.owner, write.path, path)) return null;
    const sameOwner = write.owner?.start === read.owner?.start && write.owner?.level === read.owner?.level;
    return write.phase === readPhase && sameOwner && !runsBefore ? null : write.phase;
  };
  const depth = ({ phase, owner }) => (phase > PHASE.declaration && owner ? [owner.level, owner.start] : [-1, -1]);
  let latest = null;
  for (const write of assignmentsOf(file, name, declaration)) {
    const phase = phaseOf(write);
    if (phase === null) continue;
    const [level, start] = depth(write);
    const order = latest && (phase - latest.phase || level - latest.level || start - latest.start
      || comparePaths(write.path, latest.write.path));
    if (!latest || order > 0) latest = { write, phase, level, start };
  }
  return latest?.write;
}

// Maps each assignment to the places that read its value.
function readsOf(file, name, declaration) {
  if (!declaration.reads) {
    declaration.reads = new Map();
    const offset = Math.max(0, declaration.scope[0]);
    const pattern = new RegExp(String.raw`(?<![\w.])${name}\b(?!\s*=(?![=>]))`, 'g');
    for (const match of file.code.slice(offset, declaration.scope[1]).matchAll(pattern)) {
      const index = offset + match.index;
      if (visibleDeclaration(file, name, index) !== declaration) continue;
      for (const path of pathsTo(file, index)) {
        const assignment = reachingAssignment(file, name, declaration, path);
        if (!declaration.reads.has(assignment)) declaration.reads.set(assignment, []);
        declaration.reads.get(assignment).push({ index, path });
      }
    }
  }
  return declaration.reads;
}

function assignedValue(file, name, index) {
  const { code, pairs } = file;
  const match = code.slice(index).match(new RegExp(String.raw`^${name}\s*=(?![=>])\s*${EXPRESSION}\s*(\()?`));
  if (!match) return null;
  const end = index + match[0].length;
  const called = Boolean(match[3]);
  // In "LoginCubit().repository" the member decides, not the constructor.
  const member = called ? code.slice((pairs.get(end - 1) ?? end) + 1).match(/^\s*\.(\w+)/)?.[1] : null;
  return member ? { path: member, called: false } : { path: match[1], typeArgument: match[2], called };
}

// Decides from the type visible at the position whether an expression is a Bloc or Cubit.
// The name decides only when the file shows no type, such as for an imported helper.
function isBlocExpression(file, { path: source, typeArgument, called }, position, path, seen = new Set()) {
  const segments = source.split('.').filter(Boolean);
  if (called) {
    const type = segments.find((segment) => /^_?[A-Z]/.test(segment)) ?? typeArgument?.trim();
    if (type) return /(?:Bloc|Cubit)$/.test(type);
  }
  const name = segments.at(-1) ?? '';
  const isLocal = segments.length === 1 || (segments.length === 2 && segments[0] === 'this');
  const declaration = isLocal ? visibleDeclaration(file, name, position) : null;
  if (declaration?.type) return /(?:Bloc|Cubit)$/.test(declaration.type);
  const assignment = declaration && reachingAssignment(file, name, declaration, path);
  if (assignment && !seen.has(assignment)) {
    seen.add(assignment);
    const value = assignedValue(file, name, assignment.index);
    if (value) return isBlocExpression(file, value, assignment.index, assignment.path, seen);
  }
  return /(?:bloc|cubit)$/i.test(name);
}

// Reads the expression that ends right before the given position, such as "bloc!",
// "(await buildBloc())", "LoginCubit(repo)" or "context.read<LoginBloc>()".
function expressionBefore(file, position) {
  const { code, pairs } = file;
  let end = position;
  while (end > 0 && /[\s!?]/.test(code[end - 1])) end -= 1;
  let called = false;
  if (code[end - 1] === ')') {
    const open = pairs.get(end - 1);
    if (open === undefined) return null;
    const callee = codeBefore(code, open);
    if (!/[\w>]$/.test(callee) || /\b(?:await|return)$/.test(callee)) {
      const inner = expressionBefore(file, end - 1);
      return inner && { ...inner, start: open };
    }
    called = true;
    end = open;
  }
  while (end > 0 && /\s/.test(code[end - 1])) end -= 1;
  const match = codeBefore(code, end).match(/([\w.]+)(?:<([^;(){}]*)>)?$/);
  return match && { path: match[1], typeArgument: match[2], called, start: end - match[0].length };
}

// Lists the members that are used on the expression between start and end, such as "skip"
// and "listen" in ".skip(1).listen(...)". Parentheses around the expression are followed.
// Section 0 is the expression itself. Every ".." starts a cascade section, which works on
// the same receiver without changing the value of the expression.
function membersAfter({ code, pairs }, start, end) {
  const members = [];
  let section = 0;
  let cascades = 0;
  const link = /\s*[!?]?\.(\.?)(\w+)(?:<[^;(){}]*>(?=\s*\())?/y;
  const cast = /\s*[!?]?\s+as\s+[\w.]+(?:<[^;(){}]*>)?\??/y;
  let index = end;
  while (index < code.length) {
    link.lastIndex = index;
    const match = link.exec(code);
    if (match) {
      if (match[1]) section = cascades += 1;
      index = link.lastIndex;
      members.push({ name: match[2], section, open: code[index] === '(' ? index : null });
      if (code[index] === '(') index = (pairs.get(index) ?? code.length) + 1;
      continue;
    }
    cast.lastIndex = index;
    if (cast.test(code)) {
      index = cast.lastIndex;
      continue;
    }
    const close = index + code.slice(index, index + 300).match(/^[\s!]*/)[0].length;
    const open = code[close] === ')' ? pairs.get(close) : undefined;
    if (open === undefined || open >= start || !/^[\s(]*(?:await\b[\s(]*)?$/.test(code.slice(open + 1, start))) break;
    const callee = codeBefore(code, open);
    if (/[\w>]$/.test(callee) && !/\b(?:await|return)$/.test(callee)) break;
    index = close + 1;
    section = 0;
  }
  return members;
}

// Splits the arguments or parameters between parentheses, as [start, end] positions.
function splitArguments({ code, pairs }, open) {
  const close = pairs.get(open) ?? code.length;
  const ranges = [];
  let start = open + 1;
  for (let index = start; index <= close; index += 1) {
    if (index < close && '([{'.includes(code[index])) index = pairs.get(index) ?? close;
    else if (index === close || code[index] === ',') {
      if (code.slice(start, index).trim()) ranges.push([start, index]);
      start = index + 1;
    }
  }
  return ranges;
}

// Lists the parameters of a function as { name, isNamed }.
function parametersOf(file, open) {
  return splitArguments(file, open).flatMap(([start, end]) => {
    const group = start + file.code.slice(start, end).search(/\S/);
    if ('[{'.includes(file.code[group])) {
      const isNamed = file.code[group] === '{';
      return parametersOf(file, group).map((parameter) => ({ ...parameter, isNamed }));
    }
    const name = file.code.slice(start, end).replace(/=[\s\S]*$/, '').match(/(\w+)\s*$/)?.[1];
    return name ? [{ name, isNamed: false }] : [];
  });
}

// Finds the named function in this file that a name at the position refers to.
function functionAt(file, name, position) {
  return containersOf(file).find((container) => {
    if (container.lazy || container.name !== name) return false;
    container.uses ??= usesOf(file, container);
    return container.uses.includes(position);
  });
}

// Lists the places in a function body that read a parameter.
function parameterReads(file, name, start, end, caller) {
  return [...file.code.slice(start, end).matchAll(new RegExp(String.raw`(?<![\w.])${name}\b(?!\s*:)`, 'g'))]
    .map((match) => start + match.index)
    .filter((index) => (visibleDeclaration(file, name, index)?.scope[0] ?? -1) < start)
    .map((index) => ({ index, end: index + name.length, path: [...caller, index] }));
}

// Lists the reads of the states that a stream method passes to its callbacks. A callback is
// written in place, or it is the name of a function in this file.
function callbackReads(file, open, path) {
  const { code, pairs } = file;
  const caller = path.slice(0, -1);
  return splitArguments(file, open).flatMap(([from, to]) => {
    const start = from + code.slice(from, to).search(/\S/);
    if (code[start] === '(') {
      const close = pairs.get(start) ?? to;
      const body = code.slice(close + 1, to).match(/^\s*(?:async\*?|sync\*)?\s*(?:\{|=>)/);
      if (!body) return [];
      return parametersOf(file, start)
        .flatMap(({ name }) => parameterReads(file, name, close + body[0].length, to, caller));
    }
    const [, name, method] = code.slice(start, to).match(/^(\w+)(\.add)?\s*$/) ?? [];
    if (method) return collectedReads(file, name, start, path);
    const callback = name && functionAt(file, name, start);
    if (!callback || caller.includes(start)) return [];
    return parametersOf(file, callback.parameters)
      .flatMap((parameter) => parameterReads(file, parameter.name, callback.start, callback.end, [...caller, start]));
  });
}

// Lists the reads of a list that collects states, within the test that fills it.
function collectedReads(file, name, position, path) {
  const declaration = visibleDeclaration(file, name, position);
  if (!declaration) return [];
  const test = callAround(file, path, 'blocTest|testWidgets|test');
  const [from, to] = [Math.max(0, declaration.scope[0]), declaration.scope[1]];
  return [...file.code.slice(from, to).matchAll(new RegExp(String.raw`(?<![\w.])${name}\b(?!\s*(?:=(?![=>])|\.(?:add|clear)\b))`, 'g'))]
    .map(({ index }) => from + index)
    .filter((index) => index !== declaration.index && visibleDeclaration(file, name, index) === declaration)
    .flatMap((index) => pathsTo(file, index)
      .filter((read) => isInside(test, path, read))
      .map((read) => ({ index, end: index + name.length, path: read })));
}

// Lists where the value of an expression goes when it is passed to a function in this file,
// returned from one, or added to a list.
function passedReads(file, start, before, path) {
  const { code, pairs, enclosing } = file;
  const caller = path.slice(0, -1);
  const collector = before.match(/(?<![\w.])(\w+)\.add\s*\($/);
  if (collector) return collectedReads(file, collector[1], enclosing[start] - 1 - '.add'.length, path);

  if (/(?:=>|\breturn)(?:\s*await)?$/.test(before)) {
    const container = containerAt(file, start);
    const position = caller.at(-1);
    if (!container || container.lazy || position === undefined) return [];
    const isResult = /=>(?:\s*await)?$/.test(before)
      ? code.slice(container.start, start).replace(/\bawait\b/, '').trim().replace(/^=?>/, '') === ''
      : !isInClosure(file, container.start, start);
    const call = code.slice(position).match(/^\w+\s*(?:<[^;(){}]*>)?\s*\(/);
    if (!isResult || !call) return [];
    const end = pairs.get(position + call[0].length - 1);
    return end === undefined ? [] : [{ index: position, end: end + 1, path: caller }];
  }

  const open = enclosing[start];
  const callee = code[open] === '(' && codeBefore(code, open).match(/(?<![\w.])(\w+)\s*(?:<[^;(){}]*>)?$/);
  if (!callee) return [];
  const position = code.slice(0, open).trimEnd().length - callee[0].length;
  const helper = functionAt(file, callee[1], position);
  if (!helper || caller.includes(position)) return [];
  const ranges = splitArguments(file, open);
  const argument = ranges.findIndex(([from, to]) => from <= start && to > start);
  if (argument < 0) return [];
  const label = code.slice(ranges[argument][0], start).match(/^\s*(?:(\w+)\s*:)?\s*(?:await\b)?\s*$/);
  if (!label) return [];
  const parameters = parametersOf(file, helper.parameters);
  const parameter = label[1]
    ? parameters.find(({ name }) => name === label[1])
    : parameters.filter(({ isNamed }) => !isNamed)[argument];
  return parameter ? parameterReads(file, parameter.name, helper.start, helper.end, [...caller, position]) : [];
}

// Reports whether the position is inside a function that is written inside the body that
// starts at the given position.
function isInClosure({ code, enclosing }, bodyStart, position) {
  for (let open = enclosing[position]; open > bodyStart; open = enclosing[open]) {
    if (code[open] === '{' && /\)\s*(?:async\*?|sync\*)?$/.test(codeBefore(code, open))
      && !/\b(?:if|for|while|switch|catch)\s*\([^{}]*\)$/.test(codeBefore(code, open))) return true;
  }
  return false;
}

// Reports whether the stream expression between start and end is asserted or read by hand,
// directly or through a variable that holds the stream or an awaited state. The path is the
// call path on which the expression runs. isStream is false once a variable holds a state.
function isReadManually(file, start, end, path, seen, isStream = true) {
  const { code } = file;
  file.steps += 1;
  if (file.steps > MAX_STEPS) return false;
  // In each section, the first member that does not return another stream decides the result.
  const results = new Map();
  const callbacks = [];
  for (const { name, section, open } of membersAfter(file, start, end)) {
    const isDecided = !isStream || results.has(section);
    // The callback of handleError gets an error. Futures and subscriptions pass states on.
    const passesState = isDecided ? /^(?:then|onData)$/.test(name) : name !== 'handleError';
    if (open !== null && passesState) callbacks.push(open);
    if (!isDecided && (STREAM_READERS.has(name) || STREAM_PROPERTIES.has(name))) results.set(section, name);
  }
  const isRead = [...results.values()].some((name) => STREAM_READERS.has(name));
  // Properties of the stream itself say nothing about the states that it emits.
  const isProperty = STREAM_PROPERTIES.has(results.get(0));
  const testKind = callAround(file, path, 'blocTest|testWidgets|test')?.name;
  const before = codeBefore(code, start);
  if (/\bexpect(?:Later)?\s*(?:\(\s*)+(?:await\b\s*)?(?:\(\s*)*$/.test(before)
    && testKind !== 'blocTest' && !isProperty) return true;
  // Code in blocTest may read the stream, and a widget test may wait for a state without asserting it.
  const mayWait = testKind === 'blocTest' || testKind === 'testWidgets' || (!testKind && file.widgetOnly);
  if (!mayWait && (/\bawait\b\s*(?:\(\s*)*$/.test(before) && !isProperty || isRead)) return true;
  const isFollowed = (reads, holdsStream) => reads.some((read) =>
    isReadManually(file, read.index, read.end, read.path, seen, holdsStream));
  if (callbacks.some((open) => isFollowed(callbackReads(file, open, path), false))) return true;
  if (isProperty) return false;

  const loop = isStream && before.match(/\bawait\s+for\s*\(\s*(?:[\w<>?,\s]+\s)?(\w+)\s+in$/);
  if (loop) {
    const close = file.pairs.get(file.enclosing[start]) ?? code.length;
    const body = code.slice(close + 1).match(/^\s*\{/);
    const bodyEnd = body ? file.pairs.get(close + body[0].length) ?? code.length : statementEnd(file, close + 1);
    return !mayWait || isFollowed(parameterReads(file, loop[1], close + 1, bodyEnd, path.slice(0, -1)), false);
  }
  const holdsStream = isStream && !results.has(0);
  if (isFollowed(passedReads(file, start, before, path), holdsStream)) return true;

  const alias = before.match(/\b(\w+)\s*=\s*(?:await\b\s*)?(?:\(\s*)*$/);
  if (!alias) return false;
  const [, name] = alias;
  const assignment = code.slice(0, start).trimEnd().length - alias[0].length;
  const declaration = visibleDeclaration(file, name, assignment);
  if (!declaration) return false;
  // A write to a property, such as fixture.states, has no tracked assignment.
  const caller = path.slice(0, -1).join();
  const write = assignmentsOf(file, name, declaration).find((candidate) => candidate.index === assignment
    && (candidate.phase === PHASE.initial
      ? candidate.invocation === invocationOf(file, declaration, path)
      : candidate.path.slice(0, -1).join() === caller));
  if (!write || seen.has(write)) return false;
  seen.add(write);
  return (readsOf(file, name, declaration).get(write) ?? [])
    .some((read) => isReadManually(file, read.index, read.index + name.length, read.path, seen, holdsStream));
}

// Finds a manual assertion on a Bloc/Cubit stream outside blocTest, such as
// expectLater(sut.stream, ...), await bloc!.stream.first or bloc.stream.listen(...).
// Streams of other subjects, such as a fake repository, are not transitions, and
// neither is stubbing a mock with when(() => bloc.stream).
function assertsBlocStream(file) {
  // Each assignment needs one check.
  const seen = new Set();
  return [...file.code.matchAll(/\.stream\b/g)].some(({ 0: member, index }) => {
    const subject = expressionBefore(file, index);
    return subject && pathsTo(file, index).some((path) => isBlocExpression(file, subject, index, path)
      && isReadManually(file, subject.start, index + member.length, path, seen));
  });
}

// Outside a file named for a Bloc, a plain test counts when it asserts a Bloc's state.
function assertsBlocState(file) {
  return [...file.code.matchAll(/\bexpect\s*\(\s*([\w.]+)[!?]?\.state\b/g)]
    .some(({ 0: call, 1: source, index }) => pathsTo(file, index + call.length)
      .some((path) => isBlocExpression(file, { path: source, called: false }, index, path)));
}

function isTransitionTest(testPath, file) {
  if (/\bblocTest\s*</.test(file.code)) return true;
  if (assertsBlocStream(file)) return true;
  if (file.widgetOnly) return false;
  return /_(?:bloc|cubit)_test\.dart$/.test(testPath) || (file.hasPlainTest && assertsBlocState(file));
}

function typedBlocTest(source) {
  const pattern = /\bblocTest\s*</g;
  let match;
  while ((match = pattern.exec(source))) {
    let depth = 1;
    let hasTopLevelComma = false;
    for (let index = pattern.lastIndex; index < source.length; index += 1) {
      if (source[index] === '<') depth += 1;
      else if (source[index] === ',' && depth === 1) hasTopLevelComma = true;
      else if (source[index] === '>') {
        depth -= 1;
        if (depth !== 0) continue;
        let callIndex = index + 1;
        while (/\s/.test(source[callIndex] ?? '')) callIndex += 1;
        if (hasTopLevelComma && source[callIndex] === '(') return true;
        break;
      }
    }
  }
  return false;
}

function issue(code, file, message, expected) {
  return { code, file, message, ...(expected ? { expected } : {}) };
}

export function validateTestPolicy({ projectRoot = process.cwd(), files, base } = {}) {
  const root = resolve(projectRoot);
  const pubspecPath = resolve(root, 'pubspec.yaml');
  if (!existsSync(pubspecPath)) throw new Error(`Flutter project pubspec.yaml not found: ${pubspecPath}`);
  const pubspec = readFileSync(pubspecPath, 'utf8');
  const projectName = packageName(pubspec);
  if (!projectName) throw new Error('pubspec.yaml must define a package name.');

  const candidates = files?.length ? files.map((path) => projectPath(path, root)) : changedDartFiles(root, { base });
  const testFiles = [...new Set(candidates)]
    .filter((path) => path.startsWith('test/') && path.endsWith('_test.dart'))
    .sort();
  const errors = [];
  const exceptions = [];
  const blocTestAvailable = hasDevDependency(pubspec, 'bloc_test');

  for (const file of testFiles) {
    const absolute = resolve(root, file);
    if (!existsSync(absolute)) {
      if (files?.length) throw new Error(`Test file not found: ${file}`);
      continue;
    }
    const source = readFileSync(absolute, 'utf8');
    const imports = importsFrom(source, file, root, projectName);
    const productionImports = mirroredProductionImports(imports);
    const rootReason = directive(source, ROOT_EXCEPTION);
    const expectedProduction = expectedProductionPath(file);
    const expectedDirectory = dirname(expectedProduction);
    // A test directly under test/ needs an exception to import code from a lib/ subdirectory,
    // even when it mirrors a file directly under lib/.
    const mapped = expectedDirectory === 'lib'
      ? productionImports.length === 0 && existsSync(resolve(root, expectedProduction))
      : existsSync(resolve(root, expectedProduction))
        || imports.some((path) => path.startsWith(`${expectedDirectory}/`));

    if (mapped) {
      // Mirrors a production file or sits beside the production code it imports.
    } else if (/^test\/(?:features|core)\//.test(file)) {
      errors.push(issue('TEST_PATH_UNMAPPED', file, 'Test path does not map to an existing production file or same-layer production import.', expectedProduction));
    } else if (productionImports.length && !rootReason) {
      errors.push(issue(
        'TEST_PATH_NOT_MIRRORED',
        file,
        'Tests must use the mirrored production path. Root or unrelated test directories are reserved for app-wide behavior.',
        bestExpectedPath(file, productionImports),
      ));
    } else if (rootReason) {
      exceptions.push({ code: 'ROOT_TEST_EXCEPTION', file, reason: rootReason });
    }

    const parsed = parseSource(source);
    if (!isTransitionTest(file, parsed)) continue;
    const manualReason = directive(source, MANUAL_BLOC_EXCEPTION);
    if (manualReason) {
      exceptions.push({ code: 'MANUAL_BLOC_EXCEPTION', file, reason: manualReason });
      continue;
    }
    if (!blocTestAvailable) {
      errors.push(issue('BLOC_TEST_DEPENDENCY', file, 'Bloc/Cubit transition tests require bloc_test under dev_dependencies. Run: flutter pub add --dev bloc_test'));
    }
    if (!/^\s*import\s+['"]package:bloc_test\/bloc_test\.dart['"];?/m.test(source)) {
      errors.push(issue('BLOC_TEST_IMPORT', file, 'Bloc/Cubit transition tests must import package:bloc_test/bloc_test.dart.'));
    }
    if (!typedBlocTest(parsed.code)) {
      errors.push(issue('BLOC_TEST_USAGE', file, 'Use blocTest<BlocType, StateType>(...) for Bloc/Cubit transitions, or document an approved manual exception.'));
    } else if (assertsBlocStream(parsed)) {
      errors.push(issue('BLOC_TEST_MANUAL', file, 'This file also asserts a Bloc/Cubit stream manually. Convert those tests to blocTest<BlocType, StateType>(...), or document an approved manual exception.'));
    }
  }

  return { projectRoot: root, validated: testFiles.length > 0, files: testFiles, errors, exceptions };
}

function parseArgs(argv) {
  const options = { projectRoot: process.cwd(), files: [], json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--project') {
      if (!argv[index + 1]) throw new Error('--project requires a directory.');
      options.projectRoot = argv[index += 1];
    } else if (value === '--base') {
      if (!argv[index + 1]) throw new Error('--base requires a Git ref.');
      options.base = argv[index += 1];
    } else if (value === '--file') {
      if (!argv[index + 1]) throw new Error('--file requires a project-relative test path.');
      options.files.push(argv[index += 1]);
    } else if (value === '--json') options.json = true;
    else if (value === '--help') options.help = true;
    else throw new Error(`Unknown option: ${value}`);
  }
  return options;
}

function formatResult(result) {
  if (!result.validated) {
    return 'No changed Dart tests found; nothing was validated. Pass --base <ref> to include committed work, or --file <path> for an explicit set.';
  }
  if (!result.errors.length) {
    const summary = `Test policy validation passed (${result.files.length} changed test${result.files.length === 1 ? '' : 's'}).`;
    if (!result.exceptions.length) return summary;
    const exceptions = result.exceptions
      .map(({ code, file, reason }) => `[${code}] ${file}\n  Reason: ${reason}`)
      .join('\n\n');
    return `${summary}\n\nDocumented exceptions:\n\n${exceptions}`;
  }
  const failures = result.errors.map((error) => {
    const expected = error.expected ? `\n  Expected: ${error.expected}` : '';
    return `[${error.code}] ${error.file}\n  ${error.message}${expected}`;
  }).join('\n\n');
  return `Test policy validation failed:\n\n${failures}`;
}

export function run(argv = process.argv.slice(2), { log = console.log, error = console.error } = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    log('Usage: validate-test-policy.mjs [--project <dir>] [--base <ref>] [--file <test.dart> ...] [--json]\n'
      + 'Exit codes: 0 passed, 1 violations or an error, 2 no test found to validate.');
    return 0;
  }
  const result = validateTestPolicy(options);
  const output = options.json ? JSON.stringify(result, null, 2) : formatResult(result);
  const exitCode = result.errors.length ? 1 : result.validated ? 0 : NOTHING_VALIDATED_EXIT_CODE;
  (exitCode === 1 ? error : log)(output);
  return exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    process.exitCode = run();
  } catch (reason) {
    console.error(`Test policy validation failed: ${reason.message}`);
    process.exitCode = 1;
  }
}
