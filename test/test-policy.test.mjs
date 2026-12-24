import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  changedDartFiles,
  run,
  validateTestPolicy,
} from '../src/flutter-rules/scripts/validate-test-policy.mjs';

function project({ blocTest = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'flutter-rules-policy-'));
  write(root, 'pubspec.yaml', `name: example_app\nenvironment:\n  sdk: ^3.0.0\ndev_dependencies:\n${blocTest ? '  bloc_test: ^10.0.0\n' : '  flutter_test:\n    sdk: flutter\n'}`);
  return root;
}

function write(root, path, content = '') {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function validate(root, files) {
  return validateTestPolicy({ projectRoot: root, files });
}

function withProject(options, callback) {
  const root = project(options);
  try {
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function git(root, ...args) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commitAll(root, message) {
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

const blocProduction ='lib/features/login/presentation/bloc/login_bloc.dart';
const blocTestPath = 'test/features/login/presentation/bloc/login_bloc_test.dart';
const blocImport = "import 'package:example_app/features/login/presentation/bloc/login_bloc.dart';\n";

test('validator accepts mirrored tests and typed blocTest coverage', () => {
  withProject({ blocTest: true }, (root) => {
    write(root, 'pubspec.yaml', 'name: example_app\ndev_dependencies:\n# state testing\n  bloc_test: any # pinned by the lockfile\n');
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, blocTestPath, `${blocImport}import 'package:bloc_test/bloc_test.dart';\nvoid main() { blocTest<LoginBloc<Session>, LoginState<List<Result>>>('loads', build: () => LoginBloc()); }\n`);
    const cubitProduction = 'lib/features/login/presentation/bloc/login_cubit.dart';
    const cubitTest = 'test/features/login/presentation/bloc/login_cubit_test.dart';
    write(root, cubitProduction, 'class LoginCubit {}\n');
    write(root, cubitTest, "import 'package:example_app/features/login/presentation/bloc/login_cubit.dart';\nimport 'package:bloc_test/bloc_test.dart';\nvoid main() { blocTest<LoginCubit, LoginState>('loads', build: () => LoginCubit()); }\n");
    write(root, 'lib/core/storage/user_session.dart', 'class UserSession {}\n');
    write(root, 'test/core/storage/user_session_test.dart', "import 'package:example_app/core/storage/user_session.dart';\nvoid main() {}\n");

    const result = validate(root, [blocTestPath, cubitTest, 'test/core/storage/user_session_test.dart']);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.exceptions, []);
  });
});

test('validator rejects flat feature tests and prints the mirrored destination', () => {
  withProject({}, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, 'test/login_bloc_test.dart', `${blocImport}void main() {}\n`);

    const result = validate(root, ['test/login_bloc_test.dart']);
    const placement = result.errors.find(({ code }) => code === 'TEST_PATH_NOT_MIRRORED');
    assert.equal(placement.expected, blocTestPath);
  });
});

test('validator accepts a flat legacy test after it moves to the mirrored path', () => {
  withProject({}, (root) => {
    const production = 'lib/features/login/data/repositories/login_repository_impl.dart';
    const mirrored = 'test/features/login/data/repositories/login_repository_impl_test.dart';
    const source = "import 'package:example_app/features/login/data/repositories/login_repository_impl.dart';\nvoid main() {}\n";
    write(root, production, 'class LoginRepositoryImpl {}\n');
    write(root, mirrored, source);
    assert.deepEqual(validate(root, [mirrored]).errors, []);
  });
});

test('validator rejects mirrored paths without a production mapping', () => {
  withProject({}, (root) => {
    const file = 'test/features/login/data/repositories/missing_repository_test.dart';
    write(root, file, 'void main() {}\n');
    const result = validate(root, [file]);
    assert.deepEqual(result.errors.map(({ code }) => code), ['TEST_PATH_UNMAPPED']);
    assert.equal(result.errors[0].expected, 'lib/features/login/data/repositories/missing_repository.dart');
  });
});

test('validator requires dependency, import, and typed blocTest usage', () => {
  withProject({}, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, blocTestPath, `${blocImport}void main() { test('loads', () {}); }\n`);
    const result = validate(root, [blocTestPath]);
    assert.deepEqual(result.errors.map(({ code }) => code), [
      'BLOC_TEST_DEPENDENCY',
      'BLOC_TEST_IMPORT',
      'BLOC_TEST_USAGE',
    ]);
  });
});

test('validator permits documented manual Bloc and root-test exceptions', () => {
  withProject({}, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, blocTestPath, `${blocImport}// flutter-rules: allow-manual-bloc-test -- coordinates two dependent streams\nvoid main() { test('streams', () {}); }\n`);
    write(root, 'lib/features/login/presentation/pages/login_page.dart', 'class LoginPage {}\n');
    write(root, 'test/app_flow_test.dart', "import 'package:example_app/features/login/presentation/pages/login_page.dart';\n// flutter-rules: allow-root-test -- app-wide smoke flow crosses feature boundaries\nvoid main() {}\n");

    const result = validate(root, [blocTestPath, 'test/app_flow_test.dart']);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.exceptions.map(({ code }) => code), [
      'ROOT_TEST_EXCEPTION',
      'MANUAL_BLOC_EXCEPTION',
    ]);
    const output = [];
    assert.equal(run([
      '--project', root,
      '--file', blocTestPath,
      '--file', 'test/app_flow_test.dart',
    ], { log: (message) => output.push(message) }), 0);
    assert.match(output.join('\n'), /coordinates two dependent streams/);
    assert.match(output.join('\n'), /app-wide smoke flow crosses feature boundaries/);
  });
});

test('support and app-wide tests pass while integration tests stay out of scope', () => {
  withProject({}, (root) => {
    write(root, 'test/support/fake_clock_test.dart', 'void main() {}\n');
    write(root, 'test/app_smoke_test.dart', 'void main() {}\n');
    write(root, 'integration_test/login_flow_test.dart', 'void main() {}\n');
    const result = validate(root, [
      'test/support/fake_clock_test.dart',
      'test/app_smoke_test.dart',
      'integration_test/login_flow_test.dart',
    ]);
    assert.deepEqual(result.files, ['test/app_smoke_test.dart', 'test/support/fake_clock_test.dart']);
    assert.deepEqual(result.errors, []);
  });
});

test('widget tests are exempt unless they directly assert transitions', () => {
  withProject({}, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, 'lib/features/login/presentation/pages/login_page.dart', 'class LoginPage {}\n');
    const file = 'test/features/login/presentation/pages/login_page_test.dart';
    write(root, file, `${blocImport}void main() { testWidgets('renders', (tester) async {}); }\n`);
    assert.deepEqual(validate(root, [file]).errors, []);

    write(root, file, `${blocImport}void main() { testWidgets('transitions', (tester) async { expectLater(bloc.stream, emitsInOrder([])); }); }\n`);
    assert.deepEqual(validate(root, [file]).errors.map(({ code }) => code), [
      'BLOC_TEST_DEPENDENCY',
      'BLOC_TEST_IMPORT',
      'BLOC_TEST_USAGE',
    ]);
  });
});

test('changed-file detection includes untracked Dart tests before the first commit', () => {
  withProject({}, (root) => {
    const init = spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    write(root, 'test/widget_test.dart', 'void main() {}\n');
    write(root, 'README.md', 'ignored\n');
    assert.deepEqual(changedDartFiles(root), ['test/widget_test.dart']);
  });
});

test('changed-file detection includes staged tests after a commit', () => {
  withProject({}, (root) => {
    git(root, 'init', '--quiet');
    write(root, 'test/widget_test.dart', 'void main() {}\n');
    commitAll(root, 'baseline');
    write(root, 'test/widget_test.dart', 'void main() { testWidgets(); }\n');
    git(root, 'add', 'test/widget_test.dart');
    assert.deepEqual(changedDartFiles(root), ['test/widget_test.dart']);
  });
});

test('changed-file detection is project-relative inside a larger repository', () => {
  withProject({}, (root) => {
    git(root, 'init', '--quiet');
    write(root, 'apps/mobile/pubspec.yaml', 'name: mobile\n');
    write(root, 'apps/mobile/test/widget_test.dart', 'void main() {}\n');
    write(root, 'test/other_test.dart', 'void main() {}\n');
    commitAll(root, 'baseline');
    write(root, 'apps/mobile/test/widget_test.dart', 'void main() { testWidgets(); }\n');
    write(root, 'test/other_test.dart', 'void main() { testWidgets(); }\n');
    assert.deepEqual(changedDartFiles(join(root, 'apps/mobile')), ['test/widget_test.dart']);
  });
});

test('--base validates committed tests and an empty change set is not reported as a pass', () => {
  withProject({}, (root) => {
    git(root, 'init', '--quiet');
    write(root, blocProduction, 'class LoginBloc {}\n');
    const base = commitAll(root, 'baseline');
    write(root, 'test/login_bloc_test.dart', `${blocImport}void main() {}\n`);
    commitAll(root, 'flat test');

    const output = [];
    const errors = [];
    const capture = {
      log: (message) => output.push(message),
      error: (message) => { errors.push(message); output.push(message); },
    };
    assert.equal(run(['--project', root], capture), 2);
    assert.match(output.at(-1), /nothing was validated/);
    assert.equal(run(['--project', root, '--json'], capture), 2);
    assert.equal(JSON.parse(output.at(-1)).validated, false);
    assert.deepEqual(errors, []);
    assert.throws(() => run(['--project', root, '--file', 'test/missing_test.dart'], capture), /Test file not found/);
    assert.doesNotMatch(output.at(-1), /passed/);

    assert.equal(run(['--project', root, '--base', base], capture), 1);
    assert.match(output.at(-1), /TEST_PATH_NOT_MIRRORED/);

    assert.throws(() => run(['--project', root, '--base', '--output=x'], capture), /must be a Git ref/);
    assert.throws(() => run(['--project', root, '--base'], capture), /requires a Git ref/);
  });
});

test('stream assertions require blocTest only when the subject is a Bloc or Cubit', () => {
  withProject({}, (root) => {
    const file = 'test/core/services/connectivity_service_test.dart';
    write(root, 'lib/core/services/connectivity_service.dart', 'class ConnectivityService {}\n');
    write(root, file, "import 'package:example_app/core/services/connectivity_service.dart';\nvoid main() { test('emits', () async { await expectLater(ConnectivityService().stream, emitsInOrder([true])); }); }\n");
    assert.deepEqual(validate(root, [file]).errors, []);

    write(root, 'lib/features/login/login.dart', "export 'presentation/bloc/login_bloc.dart';\n");
    write(root, file, "import 'package:example_app/features/login/login.dart';\nimport 'package:example_app/core/services/connectivity_service.dart';\nvoid main() { test('emits', () async { await expectLater(LoginBloc().stream, emitsInOrder([true])); }); }\n");
    assert.deepEqual(validate(root, [file]).errors.map(({ code }) => code), [
      'BLOC_TEST_DEPENDENCY',
      'BLOC_TEST_IMPORT',
      'BLOC_TEST_USAGE',
    ]);
  });
});

test('one blocTest does not cover undocumented manual Bloc stream assertions', () => {
  withProject({ blocTest: true }, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    const source = (extra, directive = '') => `${directive}${blocImport}import 'package:bloc_test/bloc_test.dart';\nvoid main() {\n  blocTest<LoginBloc, LoginState>('loads', build: () => LoginBloc());\n  test('extra', () async { ${extra} });\n}\n`;
    const codes = (content) => {
      write(root, blocTestPath, content);
      return validate(root, [blocTestPath]).errors.map(({ code }) => code);
    };

    for (const manual of [
      'await expectLater(bloc.stream, emits(1));',
      'expect(LoginBloc(FakeRepository()).stream, emitsInOrder([1]));',
      'await expectLater(\n    loginCubit.stream.skip(1),\n    emits(1),\n  );',
      'final sut = LoginCubit(FakeRepository());\n await expectLater(sut.stream, emits(1));',
      'final sut = LoginCubit.seeded(1);\n await expectLater(sut.stream, emits(1));',
      'late LoginCubit sut;\n await expectLater(sut.stream, emits(1));',
      'LoginBloc buildSut() => create();\n final sut = buildSut();\n await expectLater(sut.stream, emits(1));',
      'final sut = getIt<LoginCubit>();\n await expectLater(sut.stream, emits(1));',
      'await expectLater(context.read<LoginBloc>().stream, emits(1));',
      'await expectLater(bloc!.stream, emits(1));',
      'await expectLater((bloc).stream, emits(1));',
      'await expectLater((await openBloc()).stream, emits(1));',
      'expect(await bloc.stream.first, 1);',
      'final states = [];\n bloc.stream.skip(1).listen(states.add);',
      'final future = bloc.stream.take(2).toList();',
      'late final sut;\n setUp(() { sut = LoginCubit(); });\n await expectLater(sut.stream, emits(1));',
      'void check(LoginCubit sut) { expectLater(sut.stream, emits(1)); }',
      'void check({required LoginCubit sut}) => expectLater(sut.stream, emits(1));',
      'final sut = LoginCubit();\n final states = sut.stream;\n expectLater(states, emits(1));',
      'final Stream<int> states = bloc.stream.skip(1);\n final later = states.map((e) => e);\n await later.first;',
      'late Stream<int> states;\n setUp(() { states = bloc.stream; });\n states.listen(print);',
    ]) assert.deepEqual(codes(source(manual)), ['BLOC_TEST_MANUAL'], manual);

    for (const other of [
      'await expectLater(repository.stream, emits(1));',
      'await expectLater(mockBlocRepository.stream, emits(1));',
      'final bloc = FakeBlocRepository();\n await expectLater(bloc.stream, emits(1));',
      'final sut = SessionService();\n // LoginCubit sut\n await expectLater(sut.stream, emits(1));',
      "final sut = SessionService();\n log('LoginCubit sut }');\n await expectLater(sut.stream, emits(1));",
      'final sut = LoginBloc().repository;\n await expectLater(sut.stream, emits(1));',
      'when(() => bloc.stream).thenAnswer((_) => const Stream.empty());',
      'void check(FakeRepository sut) { expectLater(sut.stream, emits(1)); }',
      'final sut = FakeRepository();\n final states = sut.stream;\n expectLater(states, emits(1));',
      'final states = bloc.stream;\n provide(states);',
      'void other() { final states = repository.stream; expectLater(states, emits(1)); }\n final states = bloc.stream;',
    ]) assert.deepEqual(codes(source(other)), [], other);
    assert.deepEqual(codes(source('expect(LoginBloc().state, LoginInitial());')), []);
    assert.deepEqual(codes(source(
      'await expectLater(bloc.stream, emits(1));',
      '// flutter-rules: allow-manual-bloc-test -- coordinates two dependent streams\n',
    )), []);
  });
});

test('a subject type comes from the declaration visible at the assertion', () => {
  withProject({ blocTest: true }, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    const codes = (tests) => {
      write(root, blocTestPath, `${blocImport}import 'package:bloc_test/bloc_test.dart';\nvoid main() {\n  blocTest<LoginBloc, LoginState>('loads', build: () => LoginBloc(), act: (bloc) async { await bloc.stream.first; });\n${tests}\n}\n`);
      return validate(root, [blocTestPath]).errors.map(({ code }) => code);
    };
    const cubit = "  test('state', () { final sut = LoginCubit(); expect(sut.state, 0); });\n";
    const repository = "  test('stream', () async { final sut = FakeRepository(); await expectLater(sut.stream, emits(1)); });\n";
    assert.deepEqual(codes(cubit + repository), []);
    assert.deepEqual(codes(repository + cubit), []);
    assert.deepEqual(codes(`  late LoginCubit sut;\n${repository}`), []);
    assert.deepEqual(codes(`  late LoginCubit sut;\n${repository}  test('cubit', () async { await expectLater(sut.stream, emits(1)); });\n`), ['BLOC_TEST_MANUAL']);
  });
});

test('widget tests beside a blocTest may wait for a state but not assert it', () => {
  withProject({ blocTest: true }, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    const codes = (tests) => {
      write(root, blocTestPath, `${blocImport}import 'package:bloc_test/bloc_test.dart';\nvoid main() {\n  blocTest<LoginBloc, LoginState>('loads', build: () => LoginBloc());\n${tests}\n}\n`);
      return validate(root, [blocTestPath]).errors.map(({ code }) => code);
    };
    const wait = 'await cubit.stream.first; await tester.pump(); expect(find.text("Logged in"), findsOneWidget);';
    assert.deepEqual(codes(`testWidgets('renders', (tester) async { ${wait} });\ntest('other', () {});`), []);
    const gate = 'final state = await cubit.stream.first; if (state is LoggedIn) await tester.pump(); expect(find.text("Logged in"), findsOneWidget);';
    assert.deepEqual(codes(`testWidgets('gates', (tester) async { ${gate} });\ntest('other', () {});`), []);
    assert.deepEqual(codes(`test('waits', () async { ${wait} });`), ['BLOC_TEST_MANUAL']);
    for (const assertion of [
      'expect(await cubit.stream.first, LoggedIn());',
      'final states = cubit.stream; await expectLater(states, emits(1));',
      'final state = await cubit.stream.first; expect(state, isA<LoggedIn>());',
      'final first = cubit.stream.first; expect(await first, 1);',
    ]) assert.deepEqual(codes(`testWidgets('asserts', (tester) async { ${assertion} });`), ['BLOC_TEST_MANUAL'], assertion);
  });
});

test('a shared fixture has the value that reaches each test', () => {
  withProject({ blocTest: true }, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    const codes = (tests) => {
      write(root, blocTestPath, `${blocImport}import 'package:bloc_test/bloc_test.dart';\nvoid main() {\n  blocTest<LoginBloc, LoginState>('loads', build: () => LoginBloc());\n${tests}\n}\n`);
      return validate(root, [blocTestPath]).errors.map(({ code }) => code);
    };
    const flagged = ['BLOC_TEST_MANUAL'];
    const inTest = (body) => codes(`test('a', () { ${body} });`);
    const asserts = "test('emits', () { expectLater(states, emits(1)); });";
    const waits = "testWidgets('renders', (tester) async { await states.first; });";
    const group = (setup, tests) => `group('g', () { setUp(() { ${setup} }); ${tests} });\n`;
    const [cubit, repository] = ['states = cubit.stream;', 'states = repository.stream;'];
    const fixture = 'late Stream<int> states;\n';

    assert.deepEqual(codes(fixture + group(cubit, waits) + group(repository, asserts)), []);
    assert.deepEqual(codes(fixture + group(repository, asserts) + group(cubit, waits)), []);
    assert.deepEqual(codes(fixture + group(cubit, asserts) + group(repository, waits)), flagged);
    assert.deepEqual(codes(`${fixture}setUp(() { ${cubit} });\n${group('other();', asserts)}`), flagged);
    assert.deepEqual(codes(`${fixture}setUp(() { ${cubit} });\n${group(repository, asserts)}`), []);
    assert.deepEqual(codes(`${fixture}${asserts}\nsetUp(() { ${cubit} });`), flagged);
    assert.deepEqual(codes(`${fixture}test('a', () { ${cubit} use(states); ${repository} expectLater(states, emits(1)); });`), []);
    assert.deepEqual(codes(`${fixture}test('a', () { ${repository} use(states); ${cubit} expectLater(states, emits(1)); });`), flagged);

    // Callbacks run by phase and registration order, not by their position in the file.
    const setUp = (body) => `setUp(() { ${body} });\n`;
    const assertsNow = "test('emits', () { expectLater(states!, emits(1)); });\n";
    assert.deepEqual(codes(`${fixture}${setUp(cubit)}tearDown(() { states = null; });\n${assertsNow}`), flagged);
    assert.deepEqual(codes(`${fixture}${setUp(repository)}${assertsNow}tearDown(() { ${cubit} });\n`), []);
    assert.deepEqual(codes(`${fixture}${setUp(repository)}${assertsNow}${setUp(cubit)}`), flagged);
    assert.deepEqual(codes(`${fixture}${setUp(cubit)}${assertsNow}${setUp(repository)}`), []);
    assert.deepEqual(codes(`${fixture}${setUp(cubit)}${assertsNow}setUpAll(() { ${repository} });\n`), flagged);

    // A read sees only what ran before it.
    const setUpAll = (body) => `setUpAll(() { ${body} });\n`;
    const assertsCaptured = "test('emits', () { expectLater(captured, emits(1)); });\n";
    const captured = `${fixture}late Stream<int> captured;\n`;
    const capture = 'captured = states.skip(1);';
    assert.deepEqual(codes(captured + setUpAll(cubit) + setUpAll(capture) + setUp(repository) + assertsCaptured), flagged);
    assert.deepEqual(codes(captured + setUpAll(repository) + setUpAll(capture) + setUp(cubit) + assertsCaptured), []);
    assert.deepEqual(codes(`var states = cubit.stream;\nfinal captured = states.skip(1);\n${setUp(repository)}${assertsCaptured}`), flagged);
    assert.deepEqual(codes(`var states = repository.stream;\nfinal captured = states.skip(1);\n${setUp(cubit)}${assertsCaptured}`), []);
    assert.deepEqual(codes(`var states = cubit.stream;\ngroup('g', () { final captured = states.skip(1);\n${setUp(repository)}${assertsCaptured} });`), flagged);
    assert.deepEqual(codes(`${captured}group('g', () { ${setUp(capture)}${assertsCaptured} });\n${setUp(cubit)}`), flagged);

    // An assignment in a helper runs where the helper is used.
    const init = `void init() { ${cubit} }\n`;
    assert.deepEqual(codes(`var states = repository.stream;\n${init}setUp(init);\n${asserts}`), flagged);
    assert.deepEqual(codes(`${fixture}${init}group('a', () { setUp(init); ${waits} });\n${group(repository, asserts)}`), []);
    assert.deepEqual(codes(`${fixture}${init}test('a', () { init(); ${repository} expectLater(states, emits(1)); });`), []);
    assert.deepEqual(codes(`void check() { final states = cubit.stream; expectLater(states, emits(1)); }\ntest('a', check);`), flagged);

    // A subject that a helper creates itself has the type of its initializer.
    const checkSubject = (body) => codes(`void check() { ${body} }\ntest('emits', check);`);
    assert.deepEqual(checkSubject('final sut = LoginCubit(); expectLater(sut.stream, emits(1));'), flagged);
    assert.deepEqual(checkSubject('final cubit = FakeRepository(); expectLater(cubit.stream, emits(1));'), []);

    // Helpers with the same name in sibling groups are separate.
    const resetGroup = (body, tests) => `group('g', () { void reset() { ${body} } setUp(reset); ${tests} });\n`;
    assert.deepEqual(codes(fixture + resetGroup(repository, asserts) + resetGroup(cubit, waits)), []);
    assert.deepEqual(codes(fixture + resetGroup(repository, waits) + resetGroup(cubit, asserts)), flagged);

    // Lazy initializers run on first use, eager ones where they are written.
    const lazy = (declarations, tests) => {
      write(root, blocTestPath, `${blocImport}import 'package:bloc_test/bloc_test.dart';\n${declarations}\nvoid main() {\n  blocTest<LoginBloc, LoginState>('loads', build: () => LoginBloc());\n${tests}\n}\n`);
      return validate(root, [blocTestPath]).errors.map(({ code }) => code);
    };
    const derived = 'final captured = states.skip(1);';
    assert.deepEqual(lazy(`var states = repository.stream; ${derived}`, setUp(cubit) + assertsCaptured), flagged);
    assert.deepEqual(lazy(`var states = cubit.stream; ${derived}`, setUp(repository) + assertsCaptured), []);
    assert.deepEqual(lazy(`var states = cubit.stream; ${derived}`, assertsCaptured), flagged);
    assert.deepEqual(codes(`var states = repository.stream;\nlate final captured = states.skip(1);\n${setUp(cubit)}${assertsCaptured}`), flagged);

    // Each call of a helper has its own late variable.
    const lateHelper = `${fixture}void check() { late final captured = states.skip(1); expectLater(captured, emits(1)); }\n`;
    const calls = (body) => `test('a', () { ${body} check(); });\n`;
    assert.deepEqual(codes(lateHelper + calls(repository) + calls(cubit)), flagged);
    assert.deepEqual(codes(lateHelper + calls(cubit) + calls(repository)), flagged);
    assert.deepEqual(codes(lateHelper + calls(repository) + calls(repository)), []);
    assert.deepEqual(codes(`${lateHelper}test('a', () { ${repository} check(); ${cubit} check(); });`), flagged);

    // The first use follows the order in which the test runner calls the callbacks.
    const shareds = `late Stream<int> states; ${derived}`;
    const nested = (inner) => `group('g', () { ${setUp(`${inner} use(captured);`)}${assertsCaptured} });\n`;
    assert.deepEqual(lazy(shareds, nested(repository) + setUp(`${cubit} use(captured);`)), flagged);
    assert.deepEqual(lazy(shareds, nested(cubit) + setUp(`${repository} use(captured);`)), []);
    const tearDown = (body) => `tearDown(() { ${body} use(captured); });\n`;
    assert.deepEqual(lazy(shareds, `group('g', () { ${tearDown(repository)}test('a', () { ${cubit} expectLater(captured, emits(1)); }); });`), flagged);
    assert.deepEqual(lazy(shareds, `group('g', () { ${tearDown(cubit)}test('a', () { ${repository} expectLater(captured, emits(1)); }); });`), []);
    assert.deepEqual(lazy(shareds, `test('a', () { ${cubit} expectLater(captured, emits(1)); });\n${nested(repository)}`), flagged);
    assert.deepEqual(lazy(shareds, `test('a', () { ${repository} use(captured); });\n${nested(cubit)}`), []);

    // A file-level tearDown also runs after the blocTest above, before test a.
    assert.deepEqual(lazy(shareds, `${tearDown(repository)}test('a', () { ${cubit} expectLater(captured, emits(1)); });`), []);

    // Skipped tests and groups never run, so they cannot be the first use.
    const active = nested(cubit);
    const eager = `var states = repository.stream; ${derived}`;
    for (const skipped of [
      "group('s', () { test('s', () { use(captured); }, skip: true); });",
      "test('s', () { use(captured); }, skip: 'flaky, see issue');",
      "group('s', () { setUp(() { use(captured); }); test('s', () {}); }, skip: true);",
      "void tests() { test('s', () { use(captured); }); }\ngroup('s', tests, skip: 'later');",
    ]) assert.deepEqual(lazy(eager, `${skipped}\n${active}`), flagged, skipped);
    for (const running of ['skip: false', 'timeout: skip(1)', 'tags: x']) {
      assert.deepEqual(lazy(eager, `test('s', () { use(captured); }, ${running});\n${active}`), [], running);
    }

    // The closest explicit skip setting wins.
    for (const running of [
      "group('s', () { test('s', () { use(captured); }, skip: false); }, skip: true);",
      "group('s', () { group('t', () { test('s', () { use(captured); }); }, skip: false); }, skip: 'later');",
      "void tests() { test('s', () { use(captured); }, skip: false); }\ngroup('s', tests, skip: true);",
      "blocTest<A, B>('s', build: () => A(), verify: (_) { use(captured); }, skip: 1);",
    ]) assert.deepEqual(lazy(eager, `${running}\n${active}`), [], running);
    assert.deepEqual(lazy(eager, `group('s', () { group('t', () { test('s', () { use(captured); }); }, skip: true); }, skip: false);\n${active}`), flagged);
    assert.deepEqual(lazy(eager, `group('s', () { test('s', () { use(captured); }, skip: null); }, skip: true);\n${active}`), flagged);

    // setUpAll and tearDownAll follow their group, also when each of its tests is skipped.
    for (const hook of ['setUpAll', 'tearDownAll']) {
      const once = (skip) => `group('s', () { ${hook}(() { use(captured); }); test('s', () {}, skip: true); }${skip});\n`;
      assert.deepEqual(lazy(eager, once('') + active), [], hook);
      assert.deepEqual(lazy(eager, once(', skip: true') + active), flagged, hook);
      assert.deepEqual(lazy(eager, active + once('')), flagged, hook);
    }

    // Callbacks from addTearDown run before regular tearDown callbacks.
    const cleanup = (body, regular) => `setUp(() { ${body} addTearDown(() { use(captured); }); });\ntearDown(() { ${regular} use(captured); });\n`;
    assert.deepEqual(lazy(shareds, cleanup(cubit, repository) + assertsCaptured), flagged);
    assert.deepEqual(lazy(shareds, cleanup(repository, cubit) + assertsCaptured), []);
    const cleanupAll = "setUpAll(() { addTearDown(() { use(captured); }); });\n";
    assert.deepEqual(lazy(shareds, `${cleanupAll}${setUp(`${cubit} use(captured);`)}${assertsCaptured}`), flagged);

    const verify = (body) => `blocTest<LoginBloc, LoginState>('v', build: () => LoginBloc(), verify: (_) { ${body} });\n`;
    // Properties of the stream itself are not transitions, properties of a state are.
    const broadcast = "test('a', () { expect(isBroadcast, isTrue); });";
    assert.deepEqual(lazy('final isBroadcast = cubit.stream.isBroadcast;', verify('use(isBroadcast);') + broadcast), []);
    assert.deepEqual(inTest('expect(cubit.stream.isBroadcast, isTrue);'), []);
    assert.deepEqual(inTest('final states = cubit.stream; expect(states.isBroadcast, isTrue);'), []);
    assert.deepEqual(codes("testWidgets('a', (tester) async { final state = await cubit.stream.first; expect(state.runtimeType, LoggedIn); });"), flagged);

    const inWidgetTest = (body) => codes(`testWidgets('a', (tester) async { ${body} });`);
    for (const state of [
      'cubit.stream.cast<LoginState>().first',
      '(cubit.stream).first',
      '(cubit.stream as Stream<LoginState>).first',
      'cubit.stream.reduce((a, b) => b)',
      'cubit.stream.where((state) => state.ready).firstWhere(test)',
    ]) {
      assert.deepEqual(inWidgetTest(`final state = await ${state}; expect(state.runtimeType, LoggedIn);`), flagged, state);
      assert.deepEqual(inWidgetTest(`await ${state}; expect(find.text('a'), findsOneWidget);`), [], state);
      assert.deepEqual(inTest(`final state = ${state};`), flagged, state);
    }
    for (const stream of ['cubit.stream.cast<LoginState>()', '(cubit.stream)', 'cubit.stream.map((state) => state.first)']) {
      assert.deepEqual(inTest(`expect(${stream}.isBroadcast, isTrue);`), [], stream);
      assert.deepEqual(inTest(`final states = ${stream}; expect(states.runtimeType, Stream);`), [], stream);
      assert.deepEqual(inTest(`final states = ${stream}; expectLater(states, emits(1));`), flagged, stream);
    }

    // A cascade listens to the stream but still has the stream as its value.
    for (const cascade of [
      'cubit.stream..listen(use)',
      'cubit.stream..where((state) => state > 0).listen(use)',
      '(cubit.stream..where(test).listen(use)..map(next).first)',
      'cubit.stream?..skip(1).listen(use)',
    ]) {
      assert.deepEqual(inWidgetTest(`final states = ${cascade}; expect(states.isBroadcast, isTrue);`), [], cascade);
      assert.deepEqual(inWidgetTest(`final states = ${cascade}; expect(await states.first, 1);`), flagged, cascade);
      assert.deepEqual(inTest(`final states = ${cascade};`), flagged, cascade);
    }
    assert.deepEqual(inWidgetTest('expect((cubit.stream..skip(1).listen(use)).isBroadcast, isTrue);'), []);
    assert.deepEqual(inTest('expect((cubit.stream..skip(1).listen(use)).isBroadcast, isTrue);'), flagged);
    assert.deepEqual(inWidgetTest('final state = await (cubit.stream..listen(use)).first; expect(state.runtimeType, LoggedIn);'), flagged);
    assert.deepEqual(inTest('final states = cubit.stream..hashCode; use(states);'), []);

    // States are followed into callbacks, loops, lists and helpers, also in widget tests.
    const both = (helper, body) => codes(`${helper}\ntestWidgets('a', (tester) async { ${body} });\ntest('b', () {});`);
    for (const [helper, body] of [
      ['', 'final states = cubit.stream..skip(1).listen((state) => expect(state, 2)); expect(states.isBroadcast, isTrue);'],
      ['', 'cubit.stream.listen((state) { expect(state.value, 2); });'],
      ['', 'cubit.stream.listen((state) { final copy = state; expect(copy, 2); });'],
      ['', 'cubit.stream.map((state) { expect(state, 2); return state; }).listen(use);'],
      ['', 'cubit.stream.first.then((state) => expect(state, 2));'],
      ['', 'final first = cubit.stream.first; await first.then((state) { expect(state, 2); });'],
      ['', 'await for (final state in cubit.stream) { expect(state, 2); }'],
      ['', 'await for (final LoginState state in cubit.stream) expect(state, 2);'],
      ['', 'final states = <int>[]; cubit.stream.listen(states.add); await tester.pump(); expect(states, [1, 2]);'],
      ['', 'final states = <int>[]; cubit.stream.listen((state) => states.add(state)); expect(states.length, 2);'],
      ['void check(int state) { expect(state, 2); }', 'cubit.stream.listen(check);'],
      ['void check(int state) { expect(state, 2); }', 'cubit.stream.listen((state) => check(state));'],
      ['void check(Stream<int> states) => expectLater(states, emits(1));', 'check(cubit.stream);'],
      ['void check(String name, {required Stream<int> states}) { expectLater(states, emits(1)); }', "check('a', states: cubit.stream);"],
      ['void inner(Stream<int> s) { expectLater(s, emits(1)); }\nvoid outer(Stream<int> s) { inner(s); }', 'outer(cubit.stream);'],
      ['Stream<int> build() => cubit.stream;', 'expectLater(build(), emits(1));'],
      ['Stream<int> build() { if (x) { return cubit.stream; } return other; }', 'final states = build(); expectLater(states, emits(1));'],
      ['Future<int> next() async { return await cubit.stream.first; }', 'expect(await next(), 1);'],
      ['void check(String label, Stream<int> actual, Stream<int> other) { expectLater(actual, emits(1)); }', "check('login', cubit.stream, repository.stream);"],
      ['void check(Map<String, int> map, {required Stream<int> actual}) { expectLater(actual, emits(1)); }', 'check(<String, int>{}, actual: cubit.stream);'],
      ['void check(Stream<int> actual, {String? label}) { expectLater(actual, emits(1)); }', "check(label: 'x', cubit.stream);"],
      ['', 'final states = <int>[]; cubit.stream.listen(states.add); states.clear(); cubit.next(); await tester.pump(); expect(states, [2]);'],
      ['', 'var states = <int>[]; cubit.stream.listen((state) => states.add(state)); states = []; cubit.next(); expect(states, [2]);'],
      ['', 'cubit.stream.listen((state) { [1].forEach((other) => expect(state, other)); });'],
      ['void check(Stream<int> states) { states = states.skip(1); expectLater(states, emits(1)); }', 'check(cubit.stream);'],
      ['void check({int count = 1, required Stream<int> states}) { expectLater(states, emits(1)); }', 'check(states: cubit.stream);'],
      ['', 'final same = await cubit.stream.first == 1; expect(same, isTrue);'],
      ['', 'final sub = cubit.stream.listen(use); sub.onData((state) => expect(state, 2));'],
      ['', 'cubit.stream.listen(use)..onData((state) => expect(state, 2));'],
      ['', 'await for (final model.State state in cubit.stream.take(1)) { expect(state, 2); }'],
      ['', 'await for (final state in (cubit.stream.take(1))) { expect(state, 2); }'],
      ['', 'await for (var state in ((cubit.stream))) expect(state, 2);'],
    ]) assert.deepEqual(both(helper, body), flagged, `${helper} ${body}`);
    for (const [helper, body] of [
      ['', 'cubit.stream..skip(1).listen((state) => rebuild(state)); expect(find.text("a"), findsOneWidget);'],
      ['', 'cubit.stream.listen((_) {}, onError: (error) => expect(error, isA<StateError>()));'],
      ['', 'cubit.stream.handleError((error) => expect(error, isNull)).listen(use);'],
      ['', 'repository.stream.listen((state) => expect(state, 2));'],
      ['', 'await for (final state in cubit.stream) { if (state.done) break; }'],
      ['', 'final states = <int>[]; cubit.stream.listen(states.add); final other = <int>[]; expect(other, isEmpty);'],
      ['void check(Stream<int> a, Stream<int> b) { use(a); expectLater(b, emits(1)); }', 'check(cubit.stream, repository.stream);'],
      ['void check(int state) { use(state); }', 'cubit.stream.listen(check);'],
      // Arguments keep their position next to strings, generics and named arguments.
      ['void check(String label, Stream<int> actual, Stream<int> other) { expectLater(actual, emits(1)); }', "check('login', repository.stream, cubit.stream);"],
      ['void check(Map<String, int> map, Stream<int> actual, Stream<int> other) { expectLater(actual, emits(1)); }', 'check(<String, int>{}, repository.stream, cubit.stream);'],
      ['void check(Stream<int> other, {String? label}) { use(other); }', "check(label: 'x', cubit.stream);"],
      // A list has no states before the subscription, or after it is cleared or replaced.
      ['', 'final states = <int>[]; expect(states, isEmpty); final sub = cubit.stream.listen(states.add);'],
      ['', 'final states = <int>[]; cubit.stream.listen(states.add); await tester.pump(); states.clear(); expect(states, isEmpty); expect(states, hasLength(0));'],
      ['', 'var states = <int>[]; cubit.stream.listen(states.add); states = [1]; await tester.pump(); expect(states, [1]);'],
      // Another variable with the same name, or a new value, is not the state.
      ['', 'cubit.stream.listen((state) { [1].forEach((state) => expect(state, 1)); });'],
      ['', 'cubit.stream.listen((state) { for (final state in [1]) { expect(state, 1); } });'],
      ['', 'cubit.stream.listen((state) { int state = 1; expect(state, 1); });'],
      ['', 'cubit.stream.listen((state) { try { use(state); } catch (state) { expect(state, isNull); } });'],
      ['void check(Stream<int> states) { states = repository.stream; expectLater(states, emits(1)); }', 'check(cubit.stream);'],
      // Comparing the stream does not read its states.
      ['void check(bool same) { expect(same, isTrue); }', 'check(cubit.stream == repository.stream);'],
      ['void check(bool typed) { expect(typed, isTrue); }', 'check(cubit.stream is Stream<int>);'],
      ['bool same() => cubit.stream != repository.stream;', 'expect(same(), isTrue);'],
      ['bool same() { return cubit.stream == repository.stream; }', 'expect(same(), isTrue);'],
      ['', 'final same = cubit.stream == repository.stream; expect(same, isTrue); expect(cubit.stream == other, isFalse);'],
      // Subscriptions and completion values are not states.
      ['', 'await cubit.stream.listen(use).asFuture<int>(42).then((value) => expect(value, 42));'],
      ['', 'final value = await cubit.stream.drain(42); expect(value, 42);'],
      ['', 'final sub = cubit.stream.listen(use); expect(sub.isPaused, isFalse); expect(sub, isNotNull);'],
      ['Stream<int> build() { list.map((e) { return cubit.stream; }); return repository.stream; }', 'expectLater(build(), emits(1));'],
      ['Future<int> next() async { return await cubit.stream.first; }', 'await next(); expect(find.text("a"), findsOneWidget);'],
      ['void loop(Stream<int> s) { loop(s); }', 'loop(cubit.stream);'],
    ]) assert.deepEqual(both(helper, body), [], `${helper} ${body}`);

    // A list that setUp fills is asserted by the tests of the group.
    const list = 'final states = <int>[];\n';
    const collect = 'setUp(() { cubit.stream.listen(states.add); });\n';
    const widget = (body) => `testWidgets('w', (tester) async { ${body} });\n`;
    assert.deepEqual(codes(`${list}${collect}${widget('expect(states, [1]);')}`).includes('BLOC_TEST_MANUAL'), true);
    assert.deepEqual(codes(`${list}${widget('cubit.stream.listen(states.add);')}${widget('expect(states, isEmpty);')}`), []);

    // The blocTest exemption covers what blocTest reads, not later uses of the same stream.
    const asserted = "test('emits', () { expectLater(states, emits(1)); });";
    assert.deepEqual(lazy('final states = cubit.stream;', verify('use(states.isBroadcast);') + asserted), flagged);
    assert.deepEqual(lazy('final states = cubit.stream;', verify('expectLater(states, emits(1)); states.listen(use);')), []);
    assert.deepEqual(codes(verify('final own = cubit.stream; expectLater(own, emits(1));')), []);

    // Group bodies run before every test, so their writes reach tests outside the group.
    const useCubit = `var states = repository.stream;\nvoid useCubit() { ${cubit} }\n`;
    assert.deepEqual(codes(`${useCubit}group('g', () { useCubit(); });\n${asserts}`), flagged);
    assert.deepEqual(codes(`var states = repository.stream;\ngroup('g', () { ${cubit} });\n${asserts}`), flagged);
    assert.deepEqual(codes(`${useCubit}group('g', () { useCubit(); });\n${repository}\n${asserts}`), []);
    assert.deepEqual(codes(`${useCubit}group('g', () { setUp(useCubit); ${waits} });\n${asserts}`), []);

    // Helpers may call other helpers, and may register tests and hooks.
    const chain = `${fixture}void prepare() { ${cubit} }\nvoid start() { prepare(); }\nvoid check() { expectLater(states, emits(1)); }\n`;
    assert.deepEqual(codes(`${chain}setUp(start);\ntest('a', () { check(); });`), flagged);
    assert.deepEqual(codes(`${chain}test('a', () { start(); check(); });`), flagged);
    assert.deepEqual(codes(`${chain}test('a', () { start(); ${repository} check(); });`), []);
    const shared = `${fixture}void shared() { setUp(() { ${cubit} }); ${waits} }\n`;
    assert.deepEqual(codes(`${shared}group('a', shared);\n${group(repository, asserts)}test('b', () {});`), []);
    assert.deepEqual(codes(`${shared}group('a', () { shared(); ${asserts} });`), flagged);
    assert.deepEqual(codes(`void loop() { loop(); expectLater(cubit.stream, emits(1)); }\ntest('a', loop);`), flagged);

    // A write to a property is not a write to a variable with the same name.
    assert.deepEqual(codes("void check(Stream<int> states) { fixture.states = cubit.stream; expectLater(states, emits(1)); }\ntest('a', () { check(repository.stream); });"), []);

    // A value that is derived from the stream still counts as the stream.
    assert.deepEqual(inTest('var states = cubit.stream; states = states.skip(1); expectLater(states, emits(1));'), flagged);
    assert.deepEqual(inTest('var states = cubit.stream; states = repository.stream; expectLater(states, emits(1));'), []);
    assert.deepEqual(codes(`${fixture}${setUp(cubit)}${setUp('states = states.skip(1);')}${asserts}`), flagged);

    // A helper is judged by the tests that use it.
    const arrow = 'Future<void> check() => expectLater(states, emits(1));\n';
    const block = 'Future<void> check() async { await expectLater(states, emits(1)); }\n';
    for (const helper of [arrow, block]) {
      const usesHelper = "test('emits', check);";
      assert.deepEqual(codes(fixture + helper + group(cubit, usesHelper)), flagged);
      assert.deepEqual(codes(fixture + helper + group(cubit, waits) + group(repository, usesHelper)), []);
      assert.deepEqual(codes(fixture + helper + group(cubit, waits) + group(repository, "test('emits', () => check());")), []);
    }
    const wait = 'Future<void> settle() async { await cubit.stream.first; }\n';
    assert.deepEqual(codes(`${wait}testWidgets('a', (tester) async { await settle(); });\ntest('b', () {});`), []);
    assert.deepEqual(codes(`${wait}test('a', () async { await settle(); });`), flagged);

    const subject = "test('emits', () { expectLater(sut.stream, emits(1)); });";
    assert.deepEqual(codes(`late final sut;\n${group('sut = LoginCubit();', "test('state', () { expect(sut.state, 1); });")}${group('sut = FakeRepository();', subject)}`), []);
    assert.deepEqual(codes(`late final sut;\n${group('sut = FakeRepository();', '')}${group('sut = LoginCubit();', subject)}`), flagged);
  });
});

test('importing or naming a Bloc does not turn other assertions into transition tests', () => {
  withProject({}, (root) => {
    const page = 'lib/features/login/presentation/pages/login_page.dart';
    const file = 'test/features/login/presentation/pages/login_page_test.dart';
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, page, 'class LoginPage {}\n');
    const codes = (body) => {
      write(root, file, `${blocImport}// Drives LoginBloc.\nvoid main() { ${body} }\n`);
      return validate(root, [file]).errors.map(({ code }) => code);
    };
    const required = ['BLOC_TEST_DEPENDENCY', 'BLOC_TEST_IMPORT', 'BLOC_TEST_USAGE'];
    assert.deepEqual(codes("testWidgets('a', (tester) async { await expectLater(repository.stream, emits(1)); });"), []);
    assert.deepEqual(codes("testWidgets('a', (tester) async { await loginBloc.stream.first; });"), []);
    assert.deepEqual(codes("test('a', () { expect(formatName('x'), 'X'); });"), []);
    assert.deepEqual(codes("test('a', () { final sut = LoginBloc(); expect(sut.state, 1); });"), required);
    assert.deepEqual(codes("test('a', () async { await expectLater(LoginBloc().stream, emits(1)); });"), required);
  });
});

test('pubspec package names may be quoted or followed by a comment', () => {
  for (const name of ['example_app # the app', '"example_app"', "'example_app'  # the app", 'example_app\r']) {
    withProject({}, (root) => {
      write(root, 'pubspec.yaml', `name: ${name}\ndescription: Example\n`);
      write(root, blocProduction, 'class LoginBloc {}\n');
      write(root, 'test/login_bloc_test.dart', `${blocImport}void main() {}\n`);
      const { errors } = validate(root, ['test/login_bloc_test.dart']);
      assert.ok(errors.some(({ code }) => code === 'TEST_PATH_NOT_MIRRORED'), name);
    });
  }
});

test('every lib directory can be mirrored without a root-test exception', () => {
  withProject({}, (root) => {
    const pageImport = "import 'package:example_app/features/login/presentation/pages/login_page.dart';\n";
    write(root, 'lib/features/login/presentation/pages/login_page.dart', 'class LoginPage {}\n');
    write(root, 'lib/app/router/app_router.dart', 'class AppRouter {}\n');
    const mirrored = 'test/app/router/app_router_test.dart';
    const behavior = 'test/app/router/auth_redirect_test.dart';
    const unrelated = 'test/misc/login_page_test.dart';
    write(root, mirrored, `${pageImport}void main() {}\n`);
    write(root, behavior, `${pageImport}import 'package:example_app/app/router/app_router.dart';\nvoid main() {}\n`);
    write(root, unrelated, `${pageImport}void main() {}\n`);

    assert.deepEqual(validate(root, [mirrored, behavior]).errors, []);
    assert.deepEqual(validate(root, [unrelated]).errors.map(({ code }) => code), ['TEST_PATH_NOT_MIRRORED']);

    const routerImport = "import 'package:example_app/app/router/app_router.dart';\n";
    for (const misplaced of ['test/misc/app_router_test.dart', 'test/app_router_test.dart']) {
      write(root, misplaced, `${routerImport}void main() {}\n`);
      const [error, ...others] = validate(root, [misplaced]).errors;
      assert.deepEqual([error.code, error.expected, others.length], ['TEST_PATH_NOT_MIRRORED', mirrored, 0]);
    }
    write(root, 'lib/app.dart', 'class App {}\n');
    const appImport = "import 'package:example_app/app.dart';\n";
    const rootDirective = '// flutter-rules: allow-root-test -- app-wide smoke flow crosses feature boundaries\n';
    write(root, 'test/app_test.dart', `${appImport}void main() {}\n`);
    assert.deepEqual(validate(root, ['test/app_test.dart']).errors, []);
    write(root, 'test/app_test.dart', `${appImport}${routerImport}void main() {}\n`);
    assert.deepEqual(validate(root, ['test/app_test.dart']).errors.map(({ code }) => code), ['TEST_PATH_NOT_MIRRORED']);
    write(root, 'test/app_test.dart', `${rootDirective}${appImport}${routerImport}void main() {}\n`);
    const excepted = validate(root, ['test/app_test.dart']);
    assert.deepEqual([excepted.errors, excepted.exceptions.map(({ code }) => code)], [[], ['ROOT_TEST_EXCEPTION']]);
    write(root, 'lib/main.dart', 'void main() {}\n');
    write(root, 'test/widget_test.dart', "import 'package:example_app/main.dart';\nvoid main() {}\n");
    assert.deepEqual(validate(root, ['test/widget_test.dart']).errors, []);
  });
});

test('CLI returns failure and JSON diagnostics for violations', () => {
  withProject({}, (root) => {
    write(root, blocProduction, 'class LoginBloc {}\n');
    write(root, 'test/login_bloc_test.dart', `${blocImport}void main() {}\n`);
    const output = [];
    const errors = [];
    const code = run(['--project', root, '--file', 'test/login_bloc_test.dart', '--json'], {
      log: (message) => output.push(message),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.equal(output.length, 0);
    assert.equal(JSON.parse(errors.join('\n')).errors[0].code, 'TEST_PATH_NOT_MIRRORED');
  });
});
