const positiveNumber = value => {
  if ((typeof value !== 'number' && typeof value !== 'string') || !String(value).trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

/** The measured first cycle belongs to one identified component and shift.
 * It can fill in a missing cycle for this shift only. */
function observedCycle(part, shiftId, fromMs, toMs, asOf) {
  const reading = part.setting_cycle;
  if (!reading || !part.part_number || shiftId == null ||
      Number(reading.observed_cycle_shift_id) !== Number(shiftId)) return null;
  const reason = positiveNumber(reading.observed_cycle_reason_at);
  const start = positiveNumber(reading.observed_cycle_started_at);
  const completed = positiveNumber(reading.observed_cycle_completed_at);
  const seconds = positiveNumber(reading.observed_cycle_time_seconds);
  return reason != null && start > reason && reason * 1000 >= fromMs &&
    completed > start && completed * 1000 < toMs && completed * 1000 <= asOf &&
    completed - start === seconds ? seconds : null;
}

/** Full shift goal in the same units as the recorded machine part count.
 * The configured break total is the only deduction. A reason describes
 * actual downtime and must not change a planned target as the shift runs. */
function shiftTarget(part, { shiftId, from, to, breakMinutes, asOf = Date.now() } = {}) {
  const target = positiveNumber(part.target_qty) ?? positiveNumber(part.target);
  if (Number.isSafeInteger(target)) return { quantity: target, basis: 'configured' };

  const fromMs = new Date(from ?? NaN).getTime();
  const toMs = new Date(to ?? NaN).getTime();
  if (!Number.isFinite(fromMs) || !(toMs > fromMs)) return { quantity: null, basis: null };

  const breakValue = Number(breakMinutes ?? 0);
  if (!Number.isFinite(breakValue) || breakValue < 0) return { quantity: null, basis: null };
  const plannedSeconds = Math.max(0, (toMs - fromMs) / 1000 - breakValue * 60);
  const standard = positiveNumber(part.cycle_time_seconds);
  const cycle = standard ?? observedCycle(part, shiftId, fromMs, toMs, asOf);
  if (cycle == null || cycle < 1) return { quantity: null, basis: null };

  const quantity = Math.floor(plannedSeconds / cycle);
  if (!Number.isSafeInteger(quantity)) return { quantity: null, basis: null };
  return { quantity, basis: standard == null ? 'first_cycle_after_setting' : 'standard_cycle' };
}

module.exports = { shiftTarget };
