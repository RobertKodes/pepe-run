import { cli, run } from './common.mjs';

cli(async () => {
  process.exitCode = (await run(process.execPath, ['game/tools/make-fixtures.mjs'])).code;
});
