/** Historical schedules for reprocessing imported rebotarm.samples.v1 data.
 * Live sweeps use the preview and segment speeds from the friction server. */
const profiles = [
  "triple_both", "triple_negative", "triple_positive", "triple_negative_offset", "triple_positive_offset",
] as const;
export type TripleProfile = typeof profiles[number];
export type TripleCapture = { axis: number; profile: TripleProfile; startUrad: number };

export function isTripleProfile(value: unknown): value is TripleProfile {
  return profiles.some(profile => profile === value);
}

export function tripleSchedule(profile: TripleProfile) {
  const centered = profile === "triple_both";
  const offset = profile.endsWith("_offset");
  const speeds = centered ? [.08, .14, .20] : [.06, offset ? .09 : .11, .16];
  const rounds = centered ? 1 : 2;
  const distance = centered ? .24 : offset ? .16 : .12;
  // .4 s ramps, .3 s endpoint dwell. Offset transitions are capped at .05 rad/s.
  const transition = centered ? .12 / .08 + .7 : offset ? .04 / .05 + .7 : 0;
  let elapsed = .5 + transition;
  const blocks = speeds.map(target => {
    const start = elapsed;
    elapsed += 2 * rounds * (distance / target + .7);
    return { target, start, end: elapsed };
  });
  return { blocks, rounds, offset, duration: elapsed + transition };
}
