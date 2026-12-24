#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_EXCEPTION = 'allow-root-test';
const MANUAL_BLOC_EXCEPTION = 'allow-manual-bloc-test';
const NOTHING_VALIDATED_EXIT_CODE = 2;
const PHASE = { tearDown: -1, declaration: 0, setUpAll: 1, setUp: 2, test: 3 };
const HOOK_PHASES = {
  setUp: PHASE.setUp,
  setUpAll: PHASE.setUpAll,
  tearDown: PHASE.tearDown,
  tearDownAll: PHASE.tearDown,
  addTearDown: PHASE.tearDown,
};
const HOOKS = Object.keys(HOOK_PHASES).join('|');
const OWNERS = 'blocTest|testWidgets|test|group';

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
  return { code, pairs, enclosing, hasPlainTest, widgetOnly, declarations: new Map() };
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

// Finds the closest enclosing call of one of the named functions.
function enclosingCall({ code, enclosing }, position, names) {
  const pattern = new RegExp(String.raw`\b(${names})\s*(?:<[^;(){}]*>)?$`);
  for (let start = enclosing[position]; start >= 0; start = enclosing[start]) {
    const match = code[start] === '(' ? codeBefore(code, start).match(pattern) : null;
    if (match) return { name: match[1], start };
  }
  return null;
}

// Returns where the statement or argument that contains the position ends.
function statementEnd({ code, pairs }, position) {
  let index = position;
  while (index < code.length && !/[;,)\]}]/.test(code[index])) {
    index = '([{'.includes(code[index]) ? (pairs.get(index) ?? code.length) + 1 : index + 1;
  }
  return index;
}

// Lists the assignments to a declared variable with the time at which each one runs. An
// assignment in a setUp callback serves the group around it, or the whole file. One in a
// local helper is listed for every use of the helper, with that use as its run position.
function assignmentsOf(file, name, declaration) {
  if (!declaration.assignments) {
    const offset = Math.max(0, declaration.scope[0]);
    const pattern = new RegExp(String.raw`(?<![\w.])${name}\s*=(?![=>])`, 'g');
    declaration.assignments = [...file.code.slice(offset, declaration.scope[1]).matchAll(pattern)]
      .map((match) => offset + match.index)
      .filter((index) => visibleDeclaration(file, name, index) === declaration)
      .flatMap((index) => contextsOf(file, index).map((runsAt) => {
        const hook = enclosingCall(file, runsAt, HOOKS);
        const owner = enclosingCall(file, hook?.start ?? runsAt, OWNERS);
        const inTest = Boolean(owner) && owner.name !== 'group';
        const start = owner?.start ?? -1;
        return {
          index,
          runsAt,
          effect: statementEnd(file, runsAt),
          hook,
          phase: hook ? HOOK_PHASES[hook.name] : inTest ? PHASE.test : PHASE.declaration,
          start,
          end: file.pairs.get(start) ?? file.code.length,
        };
      }));
  }
  return declaration.assignments;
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

// Finds the assignment whose value a variable has at the position. Assignments run in
// phases: group bodies, setUpAll, setUp, then the test. Within a phase, inner groups run
// after outer ones, and callbacks run in the order in which they are registered.
function reachingAssignment(file, name, declaration, position) {
  const readHook = enclosingCall(file, position, HOOKS);
  const readOwner = enclosingCall(file, readHook?.start ?? position, OWNERS);
  const inTest = readOwner && readOwner.name !== 'group';
  // A function that no test or hook uses directly may run at any time, so assume a test.
  const readPhase = readHook && HOOK_PHASES[readHook.name] !== PHASE.tearDown ? HOOK_PHASES[readHook.name]
    : readHook || inTest || isDeferred(file, position) ? PHASE.test : PHASE.declaration;
  const rank = ({ runsAt, effect, hook, phase, start, end }) => {
    if (start >= position || end <= position) return null;
    if (runsAt <= position && position <= effect) return null;
    const runsBefore = effect < position;
    if (hook && hook.start === readHook?.start) return runsBefore ? PHASE.test : null;
    if (phase === PHASE.tearDown || phase > readPhase) return null;
    // Outer groups finish a phase first. In the same test or group, source order decides.
    const sameOwner = start === (readOwner?.start ?? -1);
    if (phase === readPhase && (phase === PHASE.test || sameOwner || phase === PHASE.declaration) && !runsBefore) {
      return phase === PHASE.test && !inTest ? phase : null;
    }
    return phase;
  };
  return assignmentsOf(file, name, declaration)
    .map((assignment) => ({ assignment, phase: rank(assignment) }))
    .filter(({ phase }) => phase !== null)
    .sort((left, right) => right.phase - left.phase
      || right.assignment.start - left.assignment.start
      || (left.phase === PHASE.declaration
        ? (right.assignment.effect < position) - (left.assignment.effect < position) : 0)
      || right.assignment.runsAt - left.assignment.runsAt
      || right.assignment.index - left.assignment.index)[0]?.assignment;
}

// Lists the named functions in the file, such as local helpers, with their bodies.
function functionsOf(file) {
  if (!file.functions) {
    const { code, pairs } = file;
    file.functions = [...code.matchAll(/\b([a-z_]\w*)\s*(?:<[^;(){}]*>)?\s*\(/g)].flatMap((match) => {
      const [, name] = match;
      if (/^(?:if|for|while|switch|catch|main)$/.test(name)) return [];
      const close = pairs.get(match.index + match[0].length - 1);
      const body = close && code.slice(close + 1, close + 40).match(/^\s*(?:async\*?|sync\*)?\s*(\{|=>)/);
      if (!body) return [];
      const start = close + body[0].length;
      const end = body[1] === '{' ? pairs.get(start) ?? code.length : statementEnd(file, start + 1);
      return [{ name, index: match.index, start, end }];
    });
  }
  return file.functions;
}

// Returns the positions from which the code at the position runs. Code in a local helper
// runs where the helper is used, so it is judged by the test and setUp of each use.
function contextsOf(file, position) {
  const helper = functionsOf(file).filter(({ start, end }) => start < position && end > position).at(-1);
  if (!helper) return [position];
  helper.uses ??= [...file.code.matchAll(new RegExp(String.raw`(?<![\w.])${helper.name}\b`, 'g'))]
    .map(({ index }) => index)
    .filter((index) => index !== helper.index && (index < helper.start || index > helper.end));
  return helper.uses.length ? helper.uses : [position];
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
      const helper = functionsOf(file).filter(({ start, end }) => start < index && end > index).at(-1);
      for (const context of contextsOf(file, index)) {
        // An assignment inside the helper itself comes last.
        const local = helper && assignmentsOf(file, name, declaration)
          .filter((assignment) => assignment.runsAt === context
            && assignment.index > helper.start && statementEnd(file, assignment.index) < index).at(-1);
        const assignment = local ?? reachingAssignment(file, name, declaration, context);
        if (!declaration.reads.has(assignment)) declaration.reads.set(assignment, []);
        declaration.reads.get(assignment).push({ index, context });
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
function isBlocExpression(file, { path, typeArgument, called }, position, seen = new Set()) {
  const segments = path.split('.').filter(Boolean);
  if (called) {
    const type = segments.find((segment) => /^_?[A-Z]/.test(segment)) ?? typeArgument?.trim();
    if (type) return /(?:Bloc|Cubit)$/.test(type);
  }
  const name = segments.at(-1) ?? '';
  const isLocal = segments.length === 1 || (segments.length === 2 && segments[0] === 'this');
  const declaration = isLocal ? visibleDeclaration(file, name, position) : null;
  if (declaration?.type) return /(?:Bloc|Cubit)$/.test(declaration.type);
  if (declaration && !seen.has(declaration.index)) {
    seen.add(declaration.index);
    const assignment = reachingAssignment(file, name, declaration, position);
    const value = assignment && assignedValue(file, name, assignment.index);
    if (value) return isBlocExpression(file, value, assignment.index, seen);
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

// Walks a call chain such as ".skip(1).listen(...)" and reports whether it reads the stream.
function readsStream({ code, pairs }, position) {
  const link = /\s*[!?]?\.(\w+)/y;
  let index = position;
  while (index < code.length) {
    link.lastIndex = index;
    const match = link.exec(code);
    if (!match) return false;
    if (/^(?:listen|toList|elementAt|(?:first|last|single)(?:Where)?)$/.test(match[1])) return true;
    index = link.lastIndex;
    if (code[index] === '(') index = (pairs.get(index) ?? code.length) + 1;
  }
  return false;
}

// Reports whether the stream expression between start and end is asserted or read by hand,
// directly or through a variable that holds the stream or an awaited state. The context is
// the position from which the expression runs.
function isReadManually(file, start, end, context, seen) {
  const { code } = file;
  const testKind = enclosingCall(file, context, 'blocTest|testWidgets|test')?.name;
  if (testKind === 'blocTest') return false;
  const before = codeBefore(code, start);
  if (/\bexpect(?:Later)?\s*(?:\(\s*)+(?:await\b\s*)?(?:\(\s*)*$/.test(before)) return true;
  // A widget test may wait for a state without asserting it.
  const mayWait = testKind === 'testWidgets' || (!testKind && file.widgetOnly);
  if (!mayWait && (/\bawait\b\s*(?:\(\s*)*$/.test(before) || readsStream(file, end))) return true;

  const alias = before.match(/\b(\w+)\s*=\s*(?:await\b\s*)?(?:\(\s*)*$/);
  if (!alias) return false;
  const [, name] = alias;
  const assignment = code.slice(0, start).trimEnd().length - alias[0].length;
  const declaration = visibleDeclaration(file, name, assignment);
  if (!declaration || seen.has(assignment)) return false;
  seen.add(assignment);
  // A write to a property, such as fixture.states, has no tracked assignment.
  const reads = readsOf(file, name, declaration);
  return assignmentsOf(file, name, declaration)
    .filter(({ index }) => index === assignment)
    .flatMap((reach) => reads.get(reach) ?? [])
    .some((use) => isReadManually(file, use.index, use.index + name.length, use.context, seen));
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
    return subject
      && isBlocExpression(file, subject, index)
      && contextsOf(file, index).some((context) =>
        isReadManually(file, subject.start, index + member.length, context, seen));
  });
}

// Outside a file named for a Bloc, a plain test counts when it asserts a Bloc's state.
function assertsBlocState(file) {
  return [...file.code.matchAll(/\bexpect\s*\(\s*([\w.]+)[!?]?\.state\b/g)]
    .some(({ 1: path, index }) => isBlocExpression(file, { path, called: false }, index));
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
