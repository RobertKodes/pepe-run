import { cli, runTests } from './common.mjs';

cli(async () => { process.exitCode = (await runTests('game/test')).code; });
