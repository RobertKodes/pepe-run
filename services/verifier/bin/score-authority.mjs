#!/usr/bin/env node
// Score authority process: ONLY the score-authority signing adapter; reads the replay verifier as a peer.
import { main } from '../main.mjs';
await main('score-authority');
