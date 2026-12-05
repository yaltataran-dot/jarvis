/**
 * The usage limit of the one Claude login: while it holds, no request goes out. There is no second login to move to.
 * The time comes from the limit itself; whether it has really lifted is only known from the next request.
 *
 * Kept free of imports so the tests can drive it with plain numbers.
 */
export function createUsageLimit() {
  let hold = null
  return {
    /** A later time never shortens an earlier one still running. */
    hold(until, clock = null) {
      if ((hold?.until ?? 0) >= until) return
      hold = { until, clock }
    },
    /** The limit in force at `now`, in the shape failures.mjs reads; null when none is. */
    blocked(now = Date.now()) {
      return hold && now < hold.until ? { until: hold.until, clock: hold.clock, limited: true, one: true } : null
    },
  }
}
