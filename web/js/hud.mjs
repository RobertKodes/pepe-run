// Pure HUD formatting for PEPE RUN practice. No DOM access here so it is testable in Node.

export function metersFromMm(mm) {
  const v = Number(mm) || 0;
  return Math.max(0, Math.floor(v / 1000));
}

export function formatMeters(mm) {
  return metersFromMm(mm).toLocaleString('en-US') + ' m';
}

export function formatSpeed(mmPerSec) {
  const v = Math.max(0, Number(mmPerSec) || 0) / 1000;
  return v.toFixed(1) + ' m/s';
}

export function formatTime(ticks) {
  const totalSec = Math.floor((Number(ticks) || 0) / 60);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m + ':' + String(s).padStart(2, '0');
}

// phase: 'ready' | 'running' | 'paused' | 'countdown' | 'dead'
export function hudState({ phase, run, best = 0, countdown = 0, rankOfLast = 0, newBest = false }) {
  const distanceMm = run ? run.distanceMm : 0;
  const s = {
    phase,
    distance: formatMeters(distanceMm),
    distanceM: metersFromMm(distanceMm),
    speed: formatSpeed(run ? run.speedMmPerSec : 0),
    time: formatTime(run ? run.tick : 0),
    best: formatMeters(best),
    bestM: metersFromMm(best),
    ducking: !!(run && run.ducking),
    airborne: !!(run && run.heightPx > 0),
    alive: run ? !!run.alive : true,
    overlay: null,
    status: '',
  };
  switch (phase) {
    case 'ready':
      s.overlay = { title: 'PRACTICE', body: 'Free practice. No wallet, no IMD, separate ranking.', action: 'Play practice' };
      s.status = 'Ready. Press Play practice, Space or tap Jump to start.';
      break;
    case 'running':
      s.status = '';
      break;
    case 'paused':
      s.overlay = { title: 'PAUSED', body: 'The run is frozen. No ticks pass while paused.', action: 'Resume' };
      s.status = 'Paused at ' + s.distance + '.';
      break;
    case 'countdown':
      s.overlay = { title: String(Math.max(1, countdown)), body: 'Get ready…', action: null };
      s.status = 'Resuming in ' + Math.max(1, countdown) + '.';
      break;
    case 'dead': {
      const body = newBest
        ? 'New personal best!'
        : 'Personal best ' + formatMeters(best) + '.';
      const rank = rankOfLast ? ' Practice rank #' + rankOfLast + '.' : '';
      s.overlay = { title: s.distance, body: body + rank, action: 'Run again' };
      s.status = 'Game over. Distance ' + s.distance + '. ' + body + rank;
      break;
    }
    default:
      break;
  }
  return s;
}
