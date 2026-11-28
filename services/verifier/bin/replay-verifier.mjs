#!/usr/bin/env node
// Replay verifier process: owns the live witness and ONLY the replay-verifier signing adapter.
import { main } from '../main.mjs';
await main('replay-verifier');
