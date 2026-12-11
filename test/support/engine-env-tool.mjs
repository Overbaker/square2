const [mode, ...args] = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('env-tool 1.0.0\n');
  process.exit(0);
}
const keys = Object.keys(process.env).sort().join(' ');
const files = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
if (mode === 'eslint') {
  process.stdout.write(JSON.stringify(files.map((f) => ({ filePath: f, messages: [{ ruleId: 'no-console', line: 1, column: 1, message: keys }] }))));
} else if (mode === 'oxlint') {
  process.stdout.write(JSON.stringify({ diagnostics: files.map((f) => ({ message: keys, code: 'eslint(no-console)', severity: 'error', filename: f, labels: [{ span: { line: 1 } }] })), number_of_files: files.length }));
} else if (mode === 'ruff') {
  process.stdout.write(JSON.stringify(files.map((f) => ({ code: 'TID251', filename: f, location: { row: 1, column: 1 }, message: keys }))));
} else if (mode === 'depcruise') {
  process.stdout.write(JSON.stringify({ summary: { violations: [{ from: 'src/a.ts', to: 'pg', unresolvedTo: keys, rule: { name: 'no-vendor', severity: 'error' } }] } }));
} else {
  process.stdout.write(JSON.stringify({ path: 'src/a.ts', line: 1, subject: keys }) + '\n');
}
