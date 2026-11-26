// Forward projection lon/lat -> world units, identical to the España strategy-map pipeline (pipeline/build.py):
// Lambert conformal conic on a sphere, the Canary Islands shifted into their inset, then X = (x - xmin) * S and
// Y = (ymax - y) * S. Checked: Madrid-Puerta de Atocha (40.4066, -3.6892) lands in the Madrid city hex (11070).
export function makeProjection(p) {
  const rad = Math.PI / 180;
  const lat1 = p.lat1 * rad, lat2 = p.lat2 * rad, lat0 = p.lat0 * rad;
  const n = Math.log(Math.cos(lat1) / Math.cos(lat2)) / Math.log(Math.tan(Math.PI / 4 + lat2 / 2) / Math.tan(Math.PI / 4 + lat1 / 2));
  const F = (Math.cos(lat1) * Math.pow(Math.tan(Math.PI / 4 + lat1 / 2), n)) / n;
  const R = p.R;
  const rho0 = (R * F) / Math.pow(Math.tan(Math.PI / 4 + lat0 / 2), n);
  const lon0 = p.lon0 * rad;
  const S = p.units_per_km, xmin = p.xmin_km, ymax = p.ymax_km, shift = p.canary_shift_km;
  return function toWorld(lon, lat) {
    const rho = (R * F) / Math.pow(Math.tan(Math.PI / 4 + (lat * rad) / 2), n);
    const th = n * (lon * rad - lon0);
    let x = rho * Math.sin(th);
    let y = rho0 - rho * Math.cos(th);
    if (lon < -12.5 && lat < 30.5) {
      x += shift[0];
      y += shift[1];
    }
    return [(x - xmin) * S, (ymax - y) * S];
  };
}
