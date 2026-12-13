// Splits an Annex B stream into access units at the access unit delimiters (NAL type 9). Shared by the fake helper
// and the tests, so both agree on what "frame N of the fixture" is.
export function splitAccessUnits(buf) {
  const starts = [];
  for (let i = 0; i + 4 < buf.length; i++) {
    const sc4 = buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1;
    if (sc4 && (buf[i + 4] & 0x1f) === 9) starts.push(i);
  }
  const out = [];
  for (let k = 0; k < starts.length; k++) out.push(buf.subarray(starts[k], k + 1 < starts.length ? starts[k + 1] : buf.length));
  return out;
}
export function isKeyAccessUnit(au) {
  for (let i = 0; i + 4 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && (au[i + 2] === 1 || (au[i + 2] === 0 && au[i + 3] === 1))) {
      const h = au[i + 2] === 1 ? au[i + 3] : au[i + 4];
      if ((h & 0x1f) === 5) return true;
    }
  }
  return false;
}
