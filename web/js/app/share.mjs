// Share text for a practice best or verified paid result. Labels the mode honestly.
export function shareText({ mode, distanceMm, entryId }) {
  const m = Math.floor(Math.max(0, Number(distanceMm) || 0) / 1000);
  if (mode === 'paid') return `PEPE RUN: ${m} m verified run (entry #${entryId | 0}). RUN. SURVIVE. WIN.`;
  return `PEPE RUN: I ran ${m} m in free practice (local, unverified). RUN. SURVIVE. WIN.`;
}
export async function share(text, nav = globalThis.navigator) {
  try { if (nav?.share) { await nav.share({ text }); return 'shared'; } } catch { return 'cancelled'; }
  try { await nav.clipboard.writeText(text); return 'copied'; } catch { return 'unavailable'; }
}
