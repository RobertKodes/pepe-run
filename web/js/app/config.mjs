// Site configuration comes only from <meta> tags the operator publishes in index.html.
// Empty / invalid values mean "not connected"; nothing is defaulted or invented.
export function readSiteConfig(doc) {
  const meta = (n) => { const m = doc.querySelector?.(`meta[name="${n}"]`); return m ? String(m.getAttribute('content') || '').trim() : ''; };
  const https = (v) => { try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && u.pathname === '/' && !u.search ? u.origin : null; } catch { return null; } };
  const sameOriginPath = (v) => (/^(\.\.?\/)*[A-Za-z0-9_\-/.]+\.json$/.test(v) && !v.includes('//') ? v : null);
  return Object.freeze({ apiBase: https(meta('peperun-api')), deploymentUrl: sameOriginPath(meta('peperun-deployment')),
    swapPolicyUrl: sameOriginPath(meta('peperun-swap-policy')) });
}
