#!/usr/bin/env node
// Fail unless the deployment artifacts, ABIs and manifest match a fresh offline Forge build.
import { run } from './build.mjs';

run({ check: true });
