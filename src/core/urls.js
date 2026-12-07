// Pulling a location out of pasted text: plain "lat, lng" or a Google Maps / Google Earth link.

const valid = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

export function parseLatLng(text) {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(String(text));
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return valid(lat, lng) ? { lat, lng } : null;
}

/**
 * Returns { lat, lng, span? } where span is roughly how many metres of ground the linked view shows.
 * Understands .../@lat,lng,17z (map), .../@lat,lng,300m (satellite), .../@lat,lng,120a,800d,... (Earth).
 */
export function parseMapUrl(text) {
  const s = String(text).trim();
  if (!/^https?:\/\//i.test(s)) return null;
  const at = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)((?:,\d+(?:\.\d+)?[a-z])*)/i.exec(s);
  if (at) {
    const lat = Number(at[1]), lng = Number(at[2]);
    if (!valid(lat, lng)) return null;
    const parts = {};
    for (const p of at[3].split(',').filter(Boolean)) parts[p.slice(-1).toLowerCase()] = Number(p.slice(0, -1));
    let span;
    if (parts.z) span = ((156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** parts.z) * 800;
    else if (parts.d) span = parts.d;
    else if (parts.m) span = parts.m;
    else if (parts.a) span = parts.a * 1.2;
    return { lat, lng, span };
  }
  const q = /[?&](?:q|ll|query|center)=(-?\d+(?:\.\d+)?)(?:,|%2C)(-?\d+(?:\.\d+)?)/i.exec(s) || /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(s);
  if (q) {
    const lat = Number(q[1]), lng = Number(q[2]);
    if (valid(lat, lng)) return { lat, lng };
  }
  return null;
}
