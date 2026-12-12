// @ts-check
/**
 * Continuum dashboard. Plain ES module, no build step. Every value shown comes
 * from the supervisor's /api routes, which read durable execution records.
 * All interpolated values are escaped.
 */

const POLL_MS = 2000;
const view = /** @type {HTMLElement} */ (document.getElementById("view"));
const banner = /** @type {HTMLElement} */ (document.getElementById("banner"));
let timer = /** @type {number | undefined} */ (undefined);
let renderToken = 0;
const ui = { search: "", status: "all" };
let lastHtml = "";

// ---------------------------------------------------------------- helpers

/** @param {unknown} value */
const esc = (value) =>
	String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/** @param {string} path @param {RequestInit} [init] */
async function api(path, init) {
	const response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) throw Object.assign(new Error(body.error ?? `${response.status}`), { status: response.status });
	return body;
}

/** @param {number | null | undefined} ms */
const duration = (ms) => (ms === null || ms === undefined ? "—" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);
/** @param {string | number} at */
const clock = (at) => {
	const d = new Date(at);
	return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};
const STATUS_TONE = /** @type {Record<string,string>} */ ({ completed: "success", failed: "error", running: "running", retrying: "warning", pending: "", unavailable: "warning" });
/** @param {string} value */
const statusBadge = (value) => `<span class="status" data-tone="${STATUS_TONE[value] ?? ""}">${esc(value)}</span>`;
/** @param {string} label @param {string} [tone] */
const tag = (label, tone = "") => `<span class="tag" data-tone="${tone}">${esc(label)}</span>`;
const empty = (/** @type {string} */ title, /** @type {string} */ body) => `<div class="empty"><strong>${esc(title)}</strong>${esc(body)}</div>`;

function setBanner(/** @type {string} */ text, tone = "warning") {
	banner.hidden = !text;
	banner.textContent = text;
	banner.dataset.tone = tone;
}

// ---------------------------------------------------------------- shell

function route() {
	const [section = "overview", id] = location.hash.replace(/^#\/?/, "").split("/");
	document.querySelectorAll("[data-nav]").forEach((a) => {
		if (/** @type {HTMLElement} */ (a).dataset.nav === section) a.setAttribute("aria-current", "page");
		else a.removeAttribute("aria-current");
	});
	return { section, id: id ? decodeURIComponent(id) : undefined };
}

async function refreshProcesses() {
	const el = /** @type {HTMLElement} */ (document.getElementById("process-status"));
	try {
		const sys = await api("/api/system");
		const p = sys.processes;
		el.innerHTML = ["worker", "engine", "publisher"]
			.map((role) => `<div class="row"><span class="text-caption">${role}</span><span class="status text-caption" data-tone="${p[role].alive ? "success" : "error"}">${p[role].alive ? `pid ${p[role].pid}` : "down"}</span></div>`)
			.join("");
		if (!p.worker.alive) setBanner("The worker is not running. If a crash scenario is in progress, the supervisor is starting a replacement; actor data may be stale until the engine moves the actors (about 15 s).");
		else setBanner("");
	} catch {
		el.innerHTML = `<span class="status text-caption" data-tone="error">supervisor unreachable</span>`;
		setBanner("The Continuum supervisor is not reachable. Start it with `pnpm up` or `pnpm demo`.", "error");
	}
}

async function render() {
	const token = ++renderToken;
	const { section, id } = route();
	try {
		const html =
			section === "workflows" ? await workflowsView(id) : section === "lab" ? await labView() : section === "publisher" ? await publisherView() : section === "system" ? await systemView() : await overviewView();
		if (token !== renderToken) return;
		// Unchanged data: leave the DOM alone (keeps scroll positions, selection and focus).
		if (html === lastHtml) return;
		lastHtml = html;
		const open = new Set([...view.querySelectorAll("details[open] > summary")].map((el) => el.textContent));
		const focused = document.activeElement?.id;
		const caret = /** @type {HTMLInputElement | null} */ (document.activeElement)?.selectionStart;
		view.innerHTML = html;
		view.querySelectorAll("details > summary").forEach((el) => {
			if (open.has(el.textContent)) /** @type {HTMLDetailsElement} */ (el.parentElement).open = true;
		});
		bind(section);
		if (focused) {
			const again = /** @type {HTMLInputElement | null} */ (document.getElementById(focused));
			again?.focus();
			if (again && typeof caret === "number" && "setSelectionRange" in again) again.setSelectionRange(caret, caret);
		}
	} catch (error) {
		if (token !== renderToken) return;
		lastHtml = "";
		view.innerHTML = empty("Could not load this view", error instanceof Error ? error.message : String(error));
	}
}

function schedule() {
	clearInterval(timer);
	timer = window.setInterval(() => {
		void refreshProcesses();
		void render();
	}, POLL_MS);
}

// ---------------------------------------------------------------- overview

async function overviewView() {
	const [o, lifecycle] = await Promise.all([api("/api/overview"), api("/api/lifecycle")]);
	const w = o.workflows;
	const r = o.recoveryLatencyMs;
	const p = o.publisher;
	const recent = lifecycle.slice(-12).reverse();
	return `
	<div class="page-head"><div class="title"><h1 class="text-page-title">Overview</h1><span class="text-secondary tabular">${w.total} workflows</span></div></div>
	${w.total === 0 ? empty("No workflows yet", "Start one from the Laboratory, or run `pnpm demo` to execute the crash-after-publish scenario.") : ""}
	<div class="metrics" role="list">
		${metric("Running", w.running)}${metric("Completed", w.completed)}${metric("Failed", w.failed)}${metric("Recovered after a crash", w.recovered)}
		${metric("Recovery latency, median", r.count ? duration(r.median) : "—", true)}
		${metric("Recovery latency, range", r.count ? `${duration(r.min)} – ${duration(r.max)}` : "—", true)}
	</div>
	<p class="text-caption" style="margin-top: var(--space-8)">Recovery latency is measured from durable records: the crash marker (or the old worker's last event) to the actor waking on the new worker. ${r.count ? `Samples: ${r.values.map(duration).join(", ")}.` : "No recoveries recorded yet."}</p>
	<section class="section"><h2 class="text-section">Publisher</h2>
		${p.available ? `<div class="metrics" role="list">${metric("Operation records", p.operations)}${metric("Requests", p.requests)}${metric("Created", p.created)}${metric("Deduplicated", p.deduplicated)}${metric("Refused (unavailable)", p.unavailable)}${metric("Conflicts", p.conflicts)}</div>` : empty("Publisher unreachable", "The publisher process is down; the supervisor restarts it after an unexpected exit.")}
	</section>
	<section class="section"><h2 class="text-section">Processes</h2>${processTable(o.processes)}</section>
	<section class="section"><h2 class="text-section">Recent lifecycle events</h2>
		${recent.length ? `<div class="table-wrap"><table><thead><tr><th>Time</th><th>Event</th><th>Detail</th></tr></thead><tbody>${recent.map((e) => `<tr><td class="mono">${clock(e.tsMs)}</td><td>${esc(e.event)}</td><td class="mono">${esc(lifecycleDetail(e))}</td></tr>`).join("")}</tbody></table></div>` : empty("No lifecycle events", "They appear when the supervisor starts, replaces or stops processes.")}
	</section>`;
}

/** @param {string} label @param {unknown} value */
const metric = (label, value, small = false) => `<div class="metric" role="listitem"><span class="text-caption">${esc(label)}</span><span class="value tabular${small ? " small" : ""}">${esc(value)}</span></div>`;

/** @param {Record<string, any>} e */
function lifecycleDetail(e) {
	const { tsMs: _t, ts: _ts, event: _e, ...rest } = e;
	return Object.entries(rest)
		.filter(([, v]) => v !== undefined && v !== null)
		.map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
		.join(" ");
}

/** @param {Record<string, {pid: number|null, alive: boolean}>} processes */
function processTable(processes) {
	return `<div class="table-wrap"><table><thead><tr><th>Process</th><th>State</th><th class="num">pid</th></tr></thead><tbody>
	${Object.entries(processes)
		.map(([role, p]) => `<tr><td>${esc(role)}</td><td><span class="status" data-tone="${p.alive ? "success" : "error"}">${p.alive ? "running" : "not running"}</span></td><td class="num mono">${esc(p.pid ?? "—")}</td></tr>`)
		.join("")}</tbody></table></div>`;
}

// ---------------------------------------------------------------- workflows

async function workflowsView(/** @type {string | undefined} */ id) {
	const list = await api("/api/workflows");
	const q = ui.search.toLowerCase();
	const rows = list.filter((/** @type {any} */ w) => (ui.status === "all" || w.status === ui.status || (ui.status === "recovered" && w.recovered)) && (!q || w.workflowId.toLowerCase().includes(q)));
	const detail = id ? await workflowDetail(id) : `<div class="empty"><strong>Select a workflow</strong>Its stages, recovery history and evidence trace appear here.</div>`;
	return `
	<div class="page-head"><div class="title"><h1 class="text-page-title">Workflows</h1><span class="text-secondary tabular">${rows.length} of ${list.length}</span></div></div>
	<div class="toolbar">
		<label class="sr-only" for="wf-search">Search workflows</label>
		<input type="search" id="wf-search" placeholder="Search by workflow id" value="${esc(ui.search)}" aria-label="Search workflows" />
		<select id="wf-status" aria-label="Filter by status">
			${["all", "running", "completed", "failed", "recovered"].map((s) => `<option value="${s}" ${ui.status === s ? "selected" : ""}>${s === "all" ? "All statuses" : s}</option>`).join("")}
		</select>
	</div>
	<div class="split">
		<div>${
			list.length === 0
				? empty("No workflows yet", "Run a scenario in the Laboratory.")
				: rows.length === 0
					? empty("No matches", "Clear the search or the status filter.")
					: `<div class="table-wrap"><table><thead><tr><th>Workflow</th><th>Status</th><th class="num">Attempts</th></tr></thead><tbody>
			${rows
				.map(
					(/** @type {any} */ w) => `<tr class="clickable" tabindex="0" data-id="${esc(w.workflowId)}" aria-selected="${w.workflowId === id}">
				<td><div class="mono">${esc(w.workflowId)}</div><div class="text-caption">${w.currentStage ? `at ${esc(w.currentStage)}` : esc(new Date(w.submittedAt).toLocaleString())}${w.recovered ? " · recovered" : ""}${w.stale ? " · stale" : ""}</div></td>
				<td>${statusBadge(w.status)}</td><td class="num">${esc(w.attempts)}</td></tr>`,
				)
				.join("")}</tbody></table></div>`
		}</div>
		<div class="detail">${detail}</div>
	</div>`;
}

const SIMULATED = { model: ["model_unavailable", "model_invalid_output"], tool: ["tool_failed", "tool_timeout"], publisher: ["publish_unavailable", "publish_uncertain"] };

async function workflowDetail(/** @type {string} */ id) {
	let d;
	try {
		d = await api(`/api/workflows/${encodeURIComponent(id)}`);
	} catch (error) {
		return empty("Workflow not available", error instanceof Error ? error.message : String(error));
	}
	if (d.unavailable) return empty("Workflow not readable yet", "Its actor is being moved to the replacement worker.");
	const faults = d.faults ?? {};
	const hasFaults = Object.keys(faults).length > 0;
	return `
	<div class="page-head" style="margin-bottom: var(--space-16)"><div class="title"><h2 class="text-section mono" style="font: var(--type-section)">${esc(d.workflowId)}</h2>${statusBadge(d.status)}</div>
		${d.stale ? `<span class="text-caption">Showing data from ${clock(d.fetchedAtMs)}; the actor is being recovered.</span>` : ""}</div>
	<dl class="kv">
		<dt>Topic</dt><dd>${esc(d.task?.topic)}</dd>
		<dt>Destination</dt><dd class="mono">${esc(d.task?.destination)}</dd>
		<dt>Fault plan</dt><dd>${hasFaults ? `${tag("injected for testing", "simulated")} <span class="mono">${esc(JSON.stringify(faults))}</span>` : `<span class="muted">none</span>`}</dd>
		<dt>Result</dt><dd class="mono">${d.result ? esc(JSON.stringify(d.result)) : d.failure ? esc(JSON.stringify(d.failure)) : "—"}</dd>
		<dt>Workers that recorded events</dt><dd class="mono">${esc([...new Set(d.history.map((/** @type {any} */ e) => e.pid))].join(" → "))}</dd>
	</dl>

	<section class="section"><h3 class="text-subheading">Stages</h3>
		<div class="table-wrap"><table><thead><tr><th>Stage</th><th>Status</th><th class="num">Attempts</th><th>Last error</th></tr></thead><tbody>
		${d.stages.map((/** @type {any} */ s) => `<tr><td>${esc(s.stage)}</td><td>${statusBadge(s.status)}</td><td class="num">${esc(s.attempts)}</td><td class="mono">${esc(s.error ?? "")}</td></tr>`).join("")}
		</tbody></table></div>
	</section>

	<section class="section"><h3 class="text-subheading">Recovery history</h3>
		${
			d.recoveries.length === 0
				? `<p class="text-secondary">No interrupted attempts. Every attempt that started also recorded an outcome.</p>`
				: `<div class="table-wrap"><table><thead><tr><th>Stage</th><th>Crash</th><th>Workers</th><th class="num">Crash → actor woken</th></tr></thead><tbody>
			${d.recoveries
				.map(
					(/** @type {any} */ r) => `<tr><td>${esc(r.stage)} attempt ${esc(r.attempt)}</td><td>${r.crashKind === "injected_crash" ? tag("real SIGKILL at fault point", "crash") : tag("external SIGKILL", "crash")}</td><td class="mono">${esc(r.oldPid)} → ${esc(r.newPid)}</td><td class="num">${duration(r.latencyMs)}${r.crashAtIsUpperBound ? `<div class="text-caption">measured from the old worker's last event; the kill came later, so this overstates the gap</div>` : r.crashKind === "external_kill" ? `<div class="text-caption">from the supervisor observing the SIGKILL exit</div>` : ""}</td></tr>`,
				)
				.join("")}</tbody></table></div>`
		}
	</section>

	<section class="section"><h3 class="text-subheading">Evidence trace</h3>
		<p class="lede">Persisted workflow events and supervisor lifecycle events in time order. Each column is one worker process.</p>
		${traceLegend()}
		${trace(d.history, d.lifecycle, faults)}
	</section>

	<section class="section"><h3 class="text-subheading">Publisher records for this workflow</h3>
		<p class="text-caption mono" style="margin-bottom: var(--space-8)">${esc(d.publisher.idempotencyKey)}</p>
		${publisherTables(d.publisher.operations, d.publisher.requests)}
	</section>

	<section class="section"><h3 class="text-subheading">Stage outputs</h3>
		<p class="text-caption" style="margin-bottom: var(--space-8)">Plan and report come from the deterministic model simulator; sources are bundled demo fixtures.</p>
		${Object.entries(d.stageOutputs)
			.map(([stage, output]) => `<details><summary>${esc(stage)} ${stage === "plan" || stage === "report" ? tag("simulated model output", "fixture") : stage === "retrieve" ? tag("demo fixtures", "fixture") : ""}</summary><pre>${esc(JSON.stringify(output, null, 2))}</pre></details>`)
			.join("") || `<p class="text-secondary">No completed stages yet.</p>`}
	</section>`;
}

function traceLegend() {
	return `<div class="legend">
		<span><i class="mark" style="background: var(--success)"></i>succeeded</span>
		<span><i class="mark" style="background: var(--warning)"></i>failed, will retry</span>
		<span><i class="mark" style="background: var(--error); border-radius: var(--radius-xs)"></i>failed terminally or killed</span>
		<span><i class="mark" style="background: var(--info)"></i>recovery</span>
		<span><i class="mark"></i>other</span>
	</div>`;
}

/**
 * @param {any[]} history @param {any[]} lifecycle @param {Record<string, any>} faults
 */
function trace(history, lifecycle, faults) {
	if (history.length === 0) return empty("No events yet", "The workflow has not started.");
	const lanes = [...new Set(history.map((e) => e.pid))];
	// Lifecycle events are shown while this workflow had work in flight; lab events only for its own run.
	const runId = history[0]?.workflowId;
	const settled = history.find((e) => e.type === "workflow_completed" || e.type === "workflow_failed");
	const until = settled ? Date.parse(settled.at) + 1000 : Number.POSITIVE_INFINITY;
	const items = [
		...history.map((e) => ({ kind: "event", t: Date.parse(e.at), e })),
		...lifecycle
			.filter((l) => (l.event.startsWith("lab_") ? l.runId === runId : /worker|engine|publisher/.test(l.event)) && l.tsMs <= until)
			.map((l) => ({ kind: "lifecycle", t: l.tsMs, e: l })),
	].sort((a, b) => a.t - b.t);
	const cols = `repeat(${lanes.length}, var(--lane-width))`;
	let lastPid = history[0].pid;
	let lastWorkerT = Date.parse(history[0].at);
	const rows = [];
	for (const item of items) {
		if (item.kind === "event") {
			const e = item.e;
			if (e.pid !== lastPid) {
				const afterSettled = settled && item.t > Date.parse(settled.at);
				rows.push(
					afterSettled
						? `<div class="trace-row lifecycle" style="--lanes: ${cols}"><div class="time">${clock(item.t)}</div>${lanes.map(() => `<div class="lane"></div>`).join("")}<div class="what">${tag("actor re-activated")}<span class="detail-text">The workflow had already finished; a later worker (${esc(e.pid)}) loaded the actor when it was read. No work re-ran.</span></div></div>`
						: `<div class="trace-row gap" style="--lanes: ${cols}"><div class="time">gap ${duration(item.t - lastWorkerT)}</div>${lanes.map(() => `<div class="lane"></div>`).join("")}<div class="what">${tag("recovery gap", "recovery")}<span class="detail-text">No events between worker ${esc(lastPid)}'s last event and worker ${esc(e.pid)}'s first.</span></div></div>`,
				);
				lastPid = e.pid;
			}
			lastWorkerT = item.t;
			rows.push(eventRow(e, lanes, cols, faults));
		} else {
			const l = item.e;
			const real = l.event === "worker_exited" && l.signal === "SIGKILL";
			rows.push(`<div class="trace-row lifecycle" style="--lanes: ${cols}"><div class="time">${clock(l.tsMs)}</div>${lanes.map(() => `<div class="lane"></div>`).join("")}<div class="what">${tag("supervisor")} ${esc(l.event)} ${real ? tag("real process termination", "crash") : ""}<span class="detail-text mono">${esc(lifecycleDetail(l))}</span></div></div>`);
		}
	}
	return `<div class="trace"><div class="trace-head" style="--lanes: ${cols}"><div>Time</div>${lanes.map((pid) => `<div title="worker process ${esc(pid)}">pid ${esc(pid)}</div>`).join("")}<div>Event</div></div>${rows.join("")}</div>`;
}

/** @param {any} e @param {number[]} lanes @param {string} cols @param {Record<string, any>} faults */
function eventRow(e, lanes, cols, faults) {
	let tone = "";
	let shape = "";
	const tags = [];
	if (["attempt_succeeded", "workflow_completed", "publish_committed"].includes(e.type)) tone = "success";
	if (e.type === "attempt_failed") {
		tone = e.retryable ? "warning" : "error";
		shape = e.retryable ? "" : "square";
		const injected = (faults.model && SIMULATED.model.includes(e.errorCategory)) || (faults.tool && SIMULATED.tool.includes(e.errorCategory)) || (faults.publisher && SIMULATED.publisher.includes(e.errorCategory)) || (faults.toolInputPaddingBytes && e.errorCategory === "invalid_input");
		if (injected) tags.push(tag("simulated fault", "simulated"));
		if (e.errorCategory) tags.push(tag(e.errorCategory));
	}
	if (e.type === "workflow_failed") { tone = "error"; shape = "square"; }
	if (e.type === "injected_crash") { tone = "error"; shape = "square"; tags.push(tag("real SIGKILL", "crash")); }
	if (e.type === "publish_reconciled" || e.recovery) { tone = tone || "info"; tags.push(tag(e.type === "publish_reconciled" ? "reconciled" : "resumed after interruption", "recovery")); }
	if (e.type === "actor_woken") { tone = "info"; shape = "ring"; }
	if (["attempt_succeeded", "publish_committed", "workflow_completed"].includes(e.type)) tags.push(tag("checkpointed", ""));
	const where = e.stage ? `${e.stage} #${e.attempt ?? "–"}` : "workflow";
	const detail = e.message ?? e.recovery ?? (e.data ? JSON.stringify(e.data) : "");
	return `<div class="trace-row" style="--lanes: ${cols}"><div class="time">${clock(e.at)}</div>${lanes
		.map((pid) => `<div class="lane">${pid === e.pid ? `<span class="mark" data-tone="${tone}" data-shape="${shape}" role="img" aria-label="${esc(e.type)} in worker ${esc(pid)}"></span>` : ""}</div>`)
		.join("")}<div class="what"><span class="mono">${esc(where)}</span> <span>${esc(e.type)}</span> ${tags.join(" ")}${detail ? `<span class="detail-text">${esc(String(detail).slice(0, 240))}</span>` : ""}</div></div>`;
}

// ---------------------------------------------------------------- publisher

/** @param {any[]} operations @param {any[]} requests */
function publisherTables(operations, requests) {
	const ops = operations.length
		? `<div class="table-wrap"><table><thead><tr><th>Idempotency key</th><th>Receipt</th><th class="num">Requests</th><th>Created</th></tr></thead><tbody>${operations
				.map((o) => `<tr><td class="mono">${esc(o.idempotencyKey)}</td><td class="mono">${esc(o.receiptId)}</td><td class="num">${esc(o.requestCount)}${o.requestCount > 1 ? ` ${tag("duplicate requests")}` : ""}</td><td class="mono">${clock(o.createdAt)}</td></tr>`)
				.join("")}</tbody></table></div>`
		: `<p class="text-secondary">No operation record: nothing was committed for this key.</p>`;
	const OUTCOME_TONE = /** @type {Record<string,string>} */ ({ created: "success", deduplicated: "info", unavailable: "warning", conflict: "error" });
	const reqs = requests.length
		? `<div class="table-wrap" style="margin-top: var(--space-12)"><table><thead><tr><th class="num">#</th><th>Received</th><th>Key</th><th>Outcome</th></tr></thead><tbody>${requests
				.map((r) => `<tr><td class="num mono">${esc(r.seq)}</td><td class="mono">${clock(r.receivedAt)}</td><td class="mono">${esc(r.idempotencyKey)}</td><td><span class="status" data-tone="${OUTCOME_TONE[r.outcome] ?? ""}">${esc(r.outcome)}</span></td></tr>`)
				.join("")}</tbody></table></div>`
		: `<p class="text-secondary" style="margin-top: var(--space-12)">No requests received for this key.</p>`;
	return ops + reqs;
}

async function publisherView() {
	const p = await api("/api/publisher");
	if (!p.available) return `<div class="page-head"><h1 class="text-page-title">Publisher</h1></div>${empty("Publisher unreachable", p.error ?? "")}`;
	const reconciledHint = `Requests with outcome "deduplicated" returned an existing receipt without a new effect. Reconciliation by lookup does not create a request; it appears in the workflow's trace as publish_reconciled.`;
	return `<div class="page-head"><div class="title"><h1 class="text-page-title">Publisher</h1><span class="text-secondary tabular">${p.operations.length} operations · ${p.requests.length} requests</span></div></div>
	<p class="lede">The simulated external service runs as its own process with its own SQLite store. It deduplicates requests that carry the same idempotency key and payload. This is deduplication within this service, not exactly-once execution in general. ${esc(reconciledHint)}</p>
	${p.operations.length === 0 && p.requests.length === 0 ? empty("No publish requests yet", "Workflows publish their report as the last stage.") : publisherTables(p.operations, [...p.requests].reverse())}`;
}

// ---------------------------------------------------------------- laboratory

async function labView() {
	const [catalog, runs, sys] = await Promise.all([api("/api/lab/scenarios"), api("/api/lab/runs"), api("/api/system")]);
	const workerUp = sys.processes.worker.alive;
	const reason = !catalog.enabled ? catalog.reason : !workerUp ? "Waiting for a worker; the supervisor is replacing it." : "";
	const FAILURE = /** @type {Record<string,[string,string]>} */ ({ none: ["no failure", "fixture"], simulated: ["simulated fault", "simulated"], real_crash: ["real process termination", "crash"] });
	return `<div class="page-head"><div class="title"><h1 class="text-page-title">Laboratory</h1><span class="text-secondary tabular">${catalog.scenarios.length} scenarios</span></div>
		<button type="button" class="button button-primary" data-run="normal" ${reason ? "disabled" : ""}>Start a normal workflow</button></div>
	${reason ? `<p class="lede" role="note">${esc(reason)}</p>` : `<p class="lede">Each scenario starts a real workflow. Crash scenarios terminate real processes owned by Continuum (SIGKILL); simulated faults are injected into the model, VM tool or publisher. Checks compare expected and observed behaviour from recorded data.</p>`}
	<div class="lab-grid">
		<div class="scenario-list" role="list">${catalog.scenarios
			.map((/** @type {any} */ s) => {
				const [label, tone] = FAILURE[s.failure] ?? ["", ""];
				return `<div class="scenario" role="listitem"><span class="letter">${esc(s.letter)}</span><div><div class="text-ui">${esc(s.title)}</div><div style="margin-top: var(--space-4)">${tag(label, tone)}</div><p>${esc(s.expected)}</p></div>
				<button type="button" class="button button-sm" data-run="${esc(s.id)}" ${reason ? "disabled" : ""} aria-label="Run scenario ${esc(s.letter)}: ${esc(s.title)}">Run</button></div>`;
			})
			.join("")}</div>
		<div>
			<h2 class="text-section" style="margin-bottom: var(--space-12)">Runs</h2>
			${runs.length === 0 ? empty("No scenario runs yet", "Run a scenario to see live progress and expected-versus-observed checks.") : runs.map(runBlock).join("")}
		</div>
	</div>`;
}

/** @param {any} run */
function runBlock(run) {
	const verdict = !run.settled ? `<span class="status" data-tone="running">in progress</span>` : run.pass ? `<span class="status" data-tone="success">matches expected</span>` : `<span class="status" data-tone="error">differs from expected</span>`;
	return `<div class="table-wrap" style="padding: var(--space-16); margin-bottom: var(--space-12)">
		<div class="page-head" style="margin-bottom: var(--space-8)"><div class="title"><span class="text-ui">${esc(run.scenario)}</span>${verdict}</div><a class="mono" href="#/workflows/${encodeURIComponent(run.workflowId)}">${esc(run.workflowId)}</a></div>
		${run.error ? `<p class="text-secondary">${esc(run.error)}</p>` : ""}
		${run.submissions ? `<p class="text-secondary">Concurrent submissions: ${esc(run.submissions.map((/** @type {any} */ s) => s.outcome).join(", "))}</p>` : ""}
		${run.actions.length > 1 ? `<p class="text-caption">Supervisor actions: ${esc(run.actions.slice(1).map((/** @type {any} */ a) => a.action).join(", "))}</p>` : ""}
		${run.checks.length ? `<ul class="checks" style="margin-top: var(--space-8)">${run.checks.map((/** @type {any} */ c) => `<li><span class="status text-caption" data-tone="${!run.settled ? "" : c.pass ? "success" : "error"}">${!run.settled ? "wait" : c.pass ? "pass" : "fail"}</span><span>${esc(c.name)}: expected <span class="mono">${esc(c.expected)}</span>, observed <span class="mono">${esc(c.observed)}</span></span></li>`).join("")}</ul>` : `<p class="text-caption">Waiting for the workflow's first records.</p>`}
	</div>`;
}

// ---------------------------------------------------------------- system

async function systemView() {
	const s = await api("/api/system");
	const kv = (/** @type {Record<string, unknown>} */ o) => `<dl class="kv">${Object.entries(o).map(([k, v]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd>`).join("")}</dl>`;
	return `<div class="page-head"><h1 class="text-page-title">System</h1></div>
	<section class="section" style="margin-top: 0"><h2 class="text-section">Versions</h2>${kv(s.versions)}</section>
	<section class="section"><h2 class="text-section">Runtime</h2>${kv({ platform: `${s.platform.os} ${s.platform.release} ${s.platform.arch}`, supported: s.platform.supported, "fault injection": s.faultsEnabled ? "enabled (local only)" : "disabled" })}</section>
	<section class="section"><h2 class="text-section">Processes</h2>${processTable(s.processes)}</section>
	<section class="section"><h2 class="text-section">Persistence</h2>${kv(s.persistence)}</section>
	<section class="section"><h2 class="text-section">Endpoints (127.0.0.1 only)</h2>${kv(s.endpoints)}</section>
	<section class="section"><h2 class="text-section">Known limitations</h2>
		<ul class="text-secondary" style="padding-left: var(--space-20); display: flex; flex-direction: column; gap: var(--space-8)">
			<li>Not production-ready; a local reliability laboratory.</li>
			<li>Workflow stages are at-least-once; there is no exactly-once execution.</li>
			<li>The publisher deduplicates by idempotency key within itself only.</li>
			<li>Recovery after a worker crash takes about 15 s, dominated by the engine's 7 s node-lost threshold plus a fixed 5 s margin.</li>
			<li>One worker at a time; durability tested against process termination, not power loss.</li>
		</ul>
	</section>`;
}

// ---------------------------------------------------------------- events

function bind(/** @type {string} */ section) {
	if (section === "workflows") {
		document.getElementById("wf-search")?.addEventListener("input", (e) => {
			ui.search = /** @type {HTMLInputElement} */ (e.target).value;
			void render();
		});
		document.getElementById("wf-status")?.addEventListener("change", (e) => {
			ui.status = /** @type {HTMLSelectElement} */ (e.target).value;
			void render();
		});
		view.querySelectorAll("tr[data-id]").forEach((row) => {
			const open = () => (location.hash = `#/workflows/${encodeURIComponent(/** @type {HTMLElement} */ (row).dataset.id ?? "")}`);
			row.addEventListener("click", open);
			row.addEventListener("keydown", (e) => {
				if (/** @type {KeyboardEvent} */ (e).key === "Enter") open();
			});
		});
	}
	if (section === "lab") {
		view.querySelectorAll("button[data-run]").forEach((button) =>
			button.addEventListener("click", async () => {
				const b = /** @type {HTMLButtonElement} */ (button);
				b.disabled = true;
				b.textContent = "Starting";
				try {
					await api("/api/lab/runs", { method: "POST", headers: { "x-continuum-lab": "1" }, body: JSON.stringify({ scenario: b.dataset.run }) });
					setBanner("");
				} catch (error) {
					setBanner(`Could not start the scenario: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
				void render();
			}),
		);
	}
}

const themeToggle = /** @type {HTMLButtonElement} */ (document.getElementById("theme-toggle"));
function applyTheme(/** @type {string} */ theme) {
	document.documentElement.dataset.theme = theme;
	themeToggle.textContent = theme === "dark" ? "Light appearance" : "Dark appearance";
	try {
		localStorage.setItem("continuum-theme", theme);
	} catch {}
}
themeToggle.addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
try {
	applyTheme(localStorage.getItem("continuum-theme") ?? "dark");
} catch {
	applyTheme("dark");
}

window.addEventListener("hashchange", () => {
	const main = /** @type {HTMLElement} */ (document.getElementById("main"));
	main.scrollTop = 0;
	lastHtml = "";
	void render();
	main.focus({ preventScroll: true });
});
if (!location.hash) location.hash = "#/overview";
void refreshProcesses();
void render();
schedule();
