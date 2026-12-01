import { runJudge } from '../../src/judge/index.mjs';

const options = JSON.parse(process.argv[2] ?? '{}');
const result = await runJudge(options);
process.stdout.write(`${JSON.stringify(result)}\n`);
