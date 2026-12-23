const date = (seconds) =>
  new Date(seconds * 1000).toLocaleString("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const time = (ms) => new Date(ms).toLocaleTimeString("en");
const labels = {
  five: "5-hour quota",
  weekly: "weekly quota",
  unknown: "quota unavailable",
  unavailable: "quota unavailable",
};

function text(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

class ProviderPanel {
  constructor(provider, label) {
    this.provider = provider;
    this.state = null;
    this.token = null;
    this.busy = false;
    this.dirty = false;
    this.serial = 0;
    this.element = document.getElementById("provider-template").content.firstElementChild.cloneNode(true);
    this.element.dataset.provider = provider;
    for (const element of this.element.querySelectorAll("[id]")) {
      element.dataset.field = element.id;
      element.id = provider + "-" + element.id;
    }
    for (const element of this.element.querySelectorAll("[for], [aria-labelledby]")) {
      for (const attribute of ["for", "aria-labelledby"]) {
        if (element.hasAttribute(attribute))
          element.setAttribute(attribute, element.getAttribute(attribute).split(" ").map(id => provider + "-" + id).join(" "));
      }
    }
    this.$ = id => this.element.querySelector(`[data-field="${id}"]`);
    this.$("provider-heading").textContent = label;
    this.element.querySelector(".panel").setAttribute("aria-labelledby", provider + "-provider-heading");
    this.$("settings").addEventListener("input", () => { this.dirty = true; });
    this.$("settings").addEventListener("submit", async event => {
      event.preventDefault();
      if (await this.command("/api/config", this.thresholds())) {
        this.dirty = false;
        this.$("toast").textContent = "Thresholds saved.";
      }
    });
    this.$("toggle").onclick = async () => {
      if (!this.state || this.busy) return;
      if (this.dirty) {
        if (!this.$("settings").reportValidity()) return;
        if (!(await this.command("/api/config", this.thresholds()))) return;
        this.dirty = false;
      }
      await this.command(this.state.enabled ? "/api/stop" : "/api/start");
    };
    document.getElementById("providers").append(this.element);
  }
  endpoint(route) { return route + "?provider=" + this.provider; }
  thresholds() {
    return { fiveReserve: Number(this.$("fiveReserve").value), weeklyReserve: Number(this.$("weeklyReserve").value) };
  }
  render(next) {
    const $ = this.$;
    const { provider, busy, dirty } = this;
    this.state = next;
    this.token = next.token ?? this.token;
    const { taskError, quotaError } = next;
    const waiting = next.paused.length > 0;
    $("status").className = "status " + (next.enabled ? (waiting || taskError ? "wait" : "live") : "");
    let status = "Stopped";
    if (next.enabled) {
      status = taskError ? "Waiting for connection" : waiting ? "Waiting for quota" : "Monitoring";
    }
    $("status").lastElementChild.textContent = status;
    $("connection").textContent = taskError ? "Task control unavailable" : next.error
      ? next.quotaStatus?.rateLimited ? "Quota check delayed" : "Connection error"
      : next.lastPoll ? "Connected" : "Connecting…";
    $("integration").hidden = !next.integration;
    $("integration").textContent = next.integration ?? "";
    $("cowork-discovery").hidden = !next.cowork?.sessions?.length;
    $("cowork-sessions").replaceChildren(...(next.cowork?.sessions ?? []).map(s =>
      text("li", s.title + (s.hookSeenAt ? " — Hook observed " + time(s.hookSeenAt) : " — No hook observed"))));

    for (const key of ["five", "weekly"]) {
      const window = next.quota?.[key];
      const reserve =
        key === "five" ? next.config.fiveReserve : next.config.weeklyReserve;
      $(key).textContent = window ? Math.round(window.remaining) : "—";
      $(key + "-bar").style.width = (window?.remaining ?? 0) + "%";
      $(key + "-bar").style.background =
        window && window.remaining <= reserve ? "#e4bd78" : "#c5e8c9";
      $(key + "-marker").style.left = reserve + "%";
      $(key + "-reset").textContent = window
        ? "Resets " + date(window.resetsAt)
        : "—";
      $(key + "-caption").textContent = "Pause at ≤ " + reserve + "% remaining";
    }
    if (!dirty) {
      $("fiveReserve").value = next.config.fiveReserve;
      $("weeklyReserve").value = next.config.weeklyReserve;
    }
    $("activity").textContent = taskError
      ? "Connection unavailable · " + next.paused.length + " tracked pauses"
      : next.active + " running · " + next.paused.length + " paused";
    const running = next.running ?? [];
    $("running").replaceChildren(
      ...(running.length
        ? running.map((conversation) => {
            const item = document.createElement("li");
            item.append(text("strong", conversation.title));
            if (conversation.goal) item.append(text("span", "Goal"));
            if (next.manualControl && conversation.local) {
              const button = text("button", "Pause");
              button.disabled = busy;
              button.onclick = () => this.command("/api/task/pause", { id: conversation.id });
              item.append(button);
            }
            return item;
          })
        : [
            Object.assign(text("li", taskError ? "Conversation activity is unavailable." : "No running conversations."), {
              className: "empty",
            }),
          ]),
    );
    $("actionhint").textContent = taskError
      ? "Quota Snooze retries the conversation connection automatically."
      : next.enabled
      ? "Monitoring continues when this tab is closed."
      : "Stopping monitoring leaves tasks paused.";
    $("toggle").textContent = next.enabled ? "Stop" : "Start";
    $("toggle").className = "primary" + (next.enabled ? " stop" : "");
    $("toggle").disabled = busy || (!next.enabled && !!taskError);
    const errors = [];
    if (taskError) {
      const quotaStatus = !quotaError && next.quota ? " Quota readings are up to date." : "";
      errors.push(taskError + " Quota Snooze cannot pause or resume conversations." + quotaStatus);
    }
    if (quotaError) {
      const retry = next.quotaStatus?.rateLimited ? " Retrying at " + time(next.quotaStatus.nextAttempt) + "." : "";
      errors.push(quotaError + retry + " Automatic resumption requires a fresh quota reading.");
    }
    if (next.error && next.error !== taskError && next.error !== quotaError) errors.push(next.error);
    $("error").hidden = errors.length === 0;
    $("error").textContent = errors.join(" ");

    $("paused-count").textContent = next.paused.length;
    $("paused").replaceChildren(
      ...(next.paused.length
        ? next.paused.map((record) => {
            const item = document.createElement("li");
            const description = document.createElement("div");
            description.append(
              text("strong", (record.goal ? "Goal: " : "") + record.title),
            );
            description.append(
              text(
                "p",
                record.error ??
                  (record.phase === "review"
                    ? "Check this conversation in " + (next.providerLabel ?? "Codex") + "."
                    : record.phase === "pausing" ? "Waiting for a hook to acknowledge the pause."
                    : record.phase === "resuming" ? "Waiting for the hook to acknowledge continuation."
                    : record.manual ? "Paused manually."
                    : record.autoResumeDisabled ? "Automatic resume is off."
                    : "Waiting for reset: " +
                      Object.keys(record.barriers)
                        .map((key) => labels[key])
                        .join(" + ")),
              ),
            );
            if (next.controlMode === "hooks" && "canResume" in record) {
              const actions = document.createElement("div");
              actions.className = "task-actions";
              if (record.canResume) {
                const resume = text("button", "Resume");
                resume.disabled = busy;
                resume.onclick = () => this.command("/api/task/resume", { id: record.id });
                actions.append(resume);
              }
              if (record.canSetAutoResume) {
                const toggle = text("button", record.autoResumeDisabled ? "Enable auto-resume" : "Disable auto-resume");
                toggle.disabled = busy;
                toggle.onclick = () => this.command("/api/task/auto-resume", { id: record.id, enabled: record.autoResumeDisabled });
                actions.append(toggle);
              }
              item.append(description, actions);
              return item;
            }
            const button = text("button", "Untrack");
            const hookManaged = next.controlMode === "hooks" || provider === "claude";
            button.disabled = busy || (hookManaged && record.phase === "review");
            if (hookManaged) button.textContent = "Disable resume";
            button.dataset.review = String(hookManaged && record.phase === "review");
            button.title =
              "Leave this task paused and disable its automatic resumption.";
            button.onclick = () => this.command("/api/forget", { id: record.id });
            if (!taskError && next.manualControl && record.phase === "paused") {
              const resume = text("button", "Resume");
              resume.disabled = busy;
              resume.onclick = () => this.command("/api/task/resume", { id: record.id });
              const actions = document.createElement("div");
              actions.className = "task-actions";
              actions.append(resume, button);
              item.append(description, actions);
              return item;
            }
            item.append(description, button);
            return item;
          })
        : [
            Object.assign(text("li", "No paused conversations."), {
              className: "empty",
            }),
          ]),
    );
    $("events").replaceChildren(
      ...(next.events.length
        ? next.events.map((event) => {
            const item = document.createElement("li");
            item.append(
              text("time", time(event.at)),
              text("span", event.message),
            );
            return item;
          })
        : [text("li", "No activity yet.")]),
    );
    const quotaCheckedAt = next.quotaStatus?.checkedAt ?? next.quota?.checkedAt;
    $("lastcheck").textContent = quotaCheckedAt
      ? "Quota read " + time(quotaCheckedAt)
      : next.lastPoll
      ? "Checked " + time(next.lastPoll)
      : "";
  }

  async refresh() {
    if (this.busy) return;
    const serial = ++this.serial;
    try {
      const response = await fetch(this.endpoint("/api/state"));
      if (!response.ok) throw Error("Panel unavailable.");
      const next = await response.json();
      // Show the running service's version, not a value baked into the page.
      if (/^\d+\.\d+\.\d+$/.test(next.version ?? ""))
        document.querySelectorAll(".version").forEach(el => { el.textContent = next.version; });
      if (serial === this.serial && !this.busy) this.render(next);
      return true;
    } catch {
      if (serial !== this.serial) return;
      this.$("error").hidden = false;
      this.$("error").textContent = "Quota Snooze is offline. Run Open Quota Snooze.cmd to restart it.";
      this.$("toggle").disabled = true;
    }
  }
  async command(route, body = {}) {
    if (this.busy) return false;
    this.busy = true;
    ++this.serial;
    this.controls(true);
    this.$("toast").textContent = "";
    try {
      const response = await fetch(this.endpoint(route), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Quota-Token": this.token },
        body: JSON.stringify(body),
      });
      const next = await response.json();
      if (!response.ok) throw Error(next.error);
      this.render(next);
      return true;
    } catch (error) {
      this.$("toast").textContent = error.message;
      return false;
    } finally {
      this.busy = false;
      this.controls(false);
    }
  }
  controls(disabled) {
    for (const element of this.$("settings").elements) element.disabled = disabled;
    this.$("toggle").disabled = disabled || !this.state || (!this.state.enabled && !!this.state.taskError);
    for (const button of this.$("running").querySelectorAll("button")) button.disabled = disabled;
    for (const button of this.$("paused").querySelectorAll("button"))
      button.disabled = disabled || button.dataset.review === "true";
  }
}
const panels = [new ProviderPanel("codex", "OpenAI local"), new ProviderPanel("claude", "Claude Code"),
  new ProviderPanel("antigravity", "Antigravity")];
const providers = document.getElementById("providers");
const shutdown = document.getElementById("shutdown");
const shutdownStatus = document.getElementById("shutdown-status");
let shuttingDown = false;
async function refresh() {
  if (shuttingDown) return;
  const checks = await Promise.allSettled(panels.map(panel => panel.refresh()));
  if (!shuttingDown) shutdown.disabled = !checks.some(check => check.value === true);
}
shutdown.addEventListener("click", async () => {
  const token = panels.find(panel => panel.token)?.token;
  if (!token || shuttingDown) return;
  shuttingDown = true;
  shutdown.disabled = true;
  providers.inert = true;
  shutdownStatus.textContent = "Shutting down Quota Snooze…";
  try {
    const response = await fetch("/api/shutdown", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Quota-Token": token },
      body: "{}",
    });
    if (!response.ok) throw Error((await response.json()).error);
    clearInterval(refreshTimer);
    providers.hidden = true;
    document.querySelector("footer").hidden = true;
    shutdown.hidden = true;
    shutdownStatus.textContent = "Quota Snooze is shut down. Run Open Quota Snooze.cmd to launch it again.";
  } catch (error) {
    shuttingDown = false;
    shutdown.disabled = false;
    providers.inert = false;
    shutdownStatus.textContent = "Could not confirm shutdown. " + error.message;
  }
});
const refreshTimer = setInterval(refresh, 3000);
void refresh();
