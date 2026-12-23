// Allowance of the Claude usage endpoint: about one request every two minutes, with
// a small burst (undocumented; estimated from logs where retrying about every minute
// got HTTP 429 after 26 to 29 minutes). Read slowly when nothing runs, and spend the
// burst when a threshold is close. Antigravity's allowance is unknown: same pace.
const slow = 5 * 60000, normal = 3 * 60000, fast = 60000, burstWindow = 15 * 60000, burstReads = 8;
// Percent per minute assumed for busy conversations, from observed heavy use.
const typicalBurn = { five: 2.5, weekly: 0.4 };

export class QuotaPace {
  constructor({ now = Date.now, state = () => null } = {}) {
    this.now = now;
    this.state = state;
    this.lastActivity = -Infinity;
    this.attempts = [];
    this.readings = [];
  }
  active() { this.lastActivity = this.now(); }
  track(read) {
    return async () => {
      this.attempts = [...this.attempts, this.now()].filter(at => this.now() - at < burstWindow);
      const q = await read();
      this.readings = [...this.readings, q].slice(-4);
      return q;
    };
  }
  // Highest recent consumption in percent per minute, never below typical use.
  burn(key) {
    let rate = typicalBurn[key];
    for (let i = 1; i < this.readings.length; i++) {
      const a = this.readings[i - 1], b = this.readings[i], minutes = (b.checkedAt - a.checkedAt) / 60000;
      if (minutes > 0 && Math.abs(a[key].resetsAt - b[key].resetsAt) <= 60)
        rate = Math.max(rate, (a[key].remaining - b[key].remaining) / minutes);
    }
    return rate;
  }
  delay(q) {
    const state = this.state();
    // Read again as soon as a window has renewed, to release held actions. A
    // reading that still shows a past reset date is retried a minute later.
    const renewals = [q.five, q.weekly].map(w => w.resetsAt * 1000 - q.checkedAt)
      .map(ms => ms >= 0 ? ms + 5000 : fast);
    let delay = slow;
    if (state?.enabled && this.lastActivity > q.checkedAt) {
      const minutes = Math.min((q.five.remaining - state.config.fiveReserve) / this.burn("five"),
        (q.weekly.remaining - state.config.weeklyReserve) / this.burn("weekly"));
      // At or below a threshold everything is already held: no need to hurry.
      if (minutes > 0) {
        const recent = this.attempts.filter(at => q.checkedAt - at < burstWindow).length;
        delay = Math.min(normal, Math.max(recent < burstReads ? fast : 2 * fast, minutes / 2 * 60000));
      }
    }
    return Math.min(delay, ...renewals);
  }
}
