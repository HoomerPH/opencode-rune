// Board (`plugins/board`): every top-level session on every connected server, sorted into
// status columns — Needs you, Error, Working, Idle, plus Offline for dead servers — so the
// answer to "who needs me?" is one glance instead of opening sessions one by one. Clicking a
// card opens that session (`Tabs.Open`); waiting cards answer permission/form requests inline
// through the same server routes the host itself uses (`crates/opencode-kit/src/client.rs`
// `reply_permission`, `session_ops.rs` `reply_form_in`/`archive`, Stop as Desktop's
// `POST /api/session/:id/interrupt?resume=true`). Todo progress mirrors the host rule in
// `features/timeline-extras/src/todos.rs`: the `todowrite` tool keeps no server state, so the
// plan is parsed from the latest completed `todowrite` tool part in the transcript.
//
// The board owns no session state: status, todos and pending requests stay host/server-owned;
// the only persisted state is the user's own column order, in the plugin's global store.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// --- Pure helpers (no services), mirroring the host parsers ---

function keyOf(s) {
    return `${s.serverId || "local"}\n${s.id}`;
}

function baseName(path) {
    if (!path) {
        return "";
    }
    const parts = String(path).split(/[\\/]/).filter((p) => p !== "");
    return parts.length > 0 ? parts[parts.length - 1] : String(path);
}

function listOf(json) {
    if (Array.isArray(json)) {
        return json;
    }
    if (json && typeof json === "object" && Array.isArray(json.data)) {
        return json.data;
    }
    return [];
}

// Mirrors `opencode_kit::model::parse_permission` (`crates/opencode-kit/src/model/pending.rs`).
function parsePermission(v) {
    if (!v || typeof v !== "object" || typeof v.id !== "string" || v.id === "") {
        return null;
    }
    const meta = v.metadata && typeof v.metadata === "object" ? v.metadata : {};
    const input = [];
    if (meta.input && typeof meta.input === "object") {
        for (const k of Object.keys(meta.input)) {
            const item = meta.input[k];
            input.push(`${k}: ${typeof item === "string" ? item : JSON.stringify(item)}`);
        }
    }
    return {
        kind: "permission",
        id: v.id,
        action: typeof v.action === "string" ? v.action : "",
        resources: Array.isArray(v.resources) ? v.resources.filter((r) => typeof r === "string") : [],
        message: typeof v.message === "string" ? v.message : "",
        input,
    };
}

// Mirrors `opencode_kit::model::parse_form` (`crates/opencode-kit/src/model/pending.rs`).
function parseForm(v) {
    if (!v || typeof v !== "object") {
        return null;
    }
    const f = v.form && typeof v.form === "object" ? v.form : v;
    if (typeof f.id !== "string" || f.id === "") {
        return null;
    }
    const st = f.state && typeof f.state === "object" ? f.state.status : null;
    if (typeof st === "string" && st !== "pending") {
        return null;
    }
    const fields = (Array.isArray(f.fields) ? f.fields : [])
        .filter((x) => x && typeof x === "object" && x.hidden !== true && x.type !== "external")
        .map((x) => ({
            key: typeof x.key === "string" ? x.key : "",
            title: typeof x.title === "string" ? x.title : "",
            description: typeof x.description === "string" ? x.description : "",
            type: typeof x.type === "string" ? x.type : "text",
            options: (Array.isArray(x.options) ? x.options : [])
                .map((o) => ({
                    value: o && typeof o.value === "string" ? o.value : "",
                    label: o && typeof o.label === "string" && o.label !== "" ? o.label : o && typeof o.value === "string" ? o.value : "",
                    description: o && typeof o.description === "string" ? o.description : "",
                }))
                .filter((o) => o.value !== ""),
            custom: x.custom === true,
            required: x.required === true,
        }));
    const secret = !!(f.metadata && typeof f.metadata === "object" && f.metadata.kind === "env-secret");
    return {
        kind: "form",
        id: f.id,
        title: typeof f.title === "string" ? f.title : "",
        fields,
        secret,
    };
}

// The board answers a form inline only when it is a single, supported field and not a secret
// request; anything else stays Open-to-answer in the session's own dock.
function supportedField(form) {
    if (form == null || form.secret || form.fields.length !== 1) {
        return null;
    }
    const f = form.fields[0];
    if (f.type === "multiselect") {
        return null;
    }
    return f;
}

// The latest completed `todowrite` call's todos, newest messages first (the host's
// `session_todos` rule, adapted to the wire shape: tool parts carry `tool`, `state.status`
// and `state.input`).
function parseTodos(messages) {
    for (const m of messages || []) {
        const parts = m && Array.isArray(m.parts) ? m.parts : [];
        for (const p of parts) {
            if (!p || typeof p !== "object") {
                continue;
            }
            const name = p.tool || p.name || "";
            const state = p.state && typeof p.state === "object" ? p.state : null;
            const status = (state && state.status) || p.status || "";
            if (name !== "todowrite" || status !== "completed") {
                continue;
            }
            const input = (state && state.input) || p.input || null;
            const raw = input && Array.isArray(input.todos) ? input.todos : [];
            const todos = raw
                .map((t) => ({
                    content: String((t && (t.content || t.text)) || ""),
                    status: t && typeof t.status === "string" ? t.status : "pending",
                }))
                .filter((t) => t.content !== "");
            if (todos.length > 0) {
                return todos;
            }
        }
    }
    return null;
}

function currentTodo(todos) {
    if (!todos || todos.length === 0) {
        return null;
    }
    for (const t of todos) {
        if (t.status === "in_progress") {
            return t;
        }
    }
    for (const t of todos) {
        if (t.status === "pending") {
            return t;
        }
    }
    return todos[todos.length - 1];
}

function truncateWords(text, max) {
    const s = String(text || "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const COLUMNS = ["needs", "error", "working", "idle", "offline"];
const DRAG_GROUP = "board-card";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Servers = ctx.GetService("Servers");
    const Server = ctx.GetService("Server");
    const Tabs = ctx.GetService("Tabs");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const Menu = ctx.GetService("Menu");
    const Layout = ctx.GetService("Layout");
    const Theme = ctx.GetService("Theme");
    const System = ctx.GetService("System");
    const Commands = ctx.GetService("Commands");
    const Store = ctx.GetService("Store");

    const changed = ctx.CreateSignal();
    const orderStore = Store.Value("order", { keys: [] });
    const searchEditor = ctx.CreateEditor();

    // Explicit UI state: the overlay is either closed, or open on a chosen project filter.
    const uiState = { open: false, project: "all" };
    let tickHandle = null;
    let enrichVersion = 0;
    const enriched = {}; // key -> { token, todos, permission, form }
    const inflight = {}; // key -> token
    const busyActions = {}; // actionKey -> true while its request runs
    const answerEditors = {}; // `${key}\n${fieldKey}` -> Editor

    function refresh() {
        changed.Fire();
    }

    function answerEditor(id) {
        let ed = answerEditors[id];
        if (ed == null) {
            ed = ctx.CreateEditor();
            answerEditors[id] = ed;
            ed.Changed.Connect(() => refresh());
        }
        return ed;
    }

    searchEditor.Changed.Connect(() => refresh());
    searchEditor.KeyPressed.Connect((key) => {
        if (key === "Escape") {
            setOpen(false);
        }
    });
    orderStore.Changed.Connect(() => refresh());
    Sessions.Changed.Connect(() => {
        syncEnrichment();
        refresh();
    });
    Servers.Changed.Connect(() => refresh());
    // A permission/form arriving or being answered anywhere re-reads the waiting cards.
    for (const prefix of ["permission.", "form."]) {
        try {
            Server.OnEvent(prefix, { server: "*" }).Connect(() => {
                syncEnrichment();
                refresh();
            });
        } catch {
            // Event prefixes are best-effort; Sessions.Changed still drives the board.
        }
    }

    // --- Model ---

    function classify(s, serverInfos) {
        const info = serverInfos[s.serverId || "local"];
        if (info && info.state !== "ready") {
            return "offline";
        }
        const status = s.status || (s.busy ? "busy" : "idle");
        if (status === "waiting-permission" || status === "waiting-question") {
            return "needs";
        }
        if (status === "error") {
            return "error";
        }
        if (status === "busy") {
            return "working";
        }
        return "idle";
    }

    function orderKeys() {
        const v = orderStore.Get();
        return v && Array.isArray(v.keys) ? v.keys.filter((k) => typeof k === "string") : [];
    }

    function sortColumn(list, column) {
        const keys = orderKeys();
        const rank = {};
        keys.forEach((k, i) => {
            rank[k] = i;
        });
        const fallback = (a, b) => {
            const au = a.updated || 0;
            const bu = b.updated || 0;
            // Needs-you is longest-waiting first; every other column is freshest first.
            return column === "needs" ? au - bu : bu - au;
        };
        return [...list].sort((a, b) => {
            const ka = keyOf(a);
            const kb = keyOf(b);
            const ra = rank[ka];
            const rb = rank[kb];
            if (ra != null && rb != null) {
                return ra - rb;
            }
            if (ra != null) {
                return -1;
            }
            if (rb != null) {
                return 1;
            }
            return fallback(a, b);
        });
    }

    function buildModel() {
        let all = [];
        try {
            all = Sessions.List({ server: "*" }) || [];
        } catch {
            all = [];
        }
        const serverInfos = {};
        let serverList = [];
        try {
            serverList = Servers.List() || [];
        } catch {
            serverList = [];
        }
        for (const info of serverList) {
            if (info && typeof info.key === "string") {
                serverInfos[info.key] = info;
            }
        }
        const childrenCount = {};
        for (const s of all) {
            if (s.parentId) {
                childrenCount[s.parentId] = (childrenCount[s.parentId] || 0) + 1;
            }
        }
        const roots = all.filter((s) => !s.parentId);
        const serverIds = {};
        for (const s of roots) {
            serverIds[s.serverId || "local"] = true;
        }
        const groups = {};
        for (const s of roots) {
            const gk = s.projectId || s.directory || "";
            if (groups[gk] == null) {
                groups[gk] = {
                    key: gk,
                    label: baseName(s.directory) || (gk === "" ? I18n.T("noProject") : gk),
                    count: 0,
                };
            }
            groups[gk].count += 1;
        }
        const groupList = Object.keys(groups)
            .map((k) => groups[k])
            .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : a.key < b.key ? -1 : 1));

        const query = searchEditor.Text().trim().toLowerCase();
        const columnsAll = { needs: [], error: [], working: [], idle: [], offline: [] };
        const byKey = {};
        for (const s of roots) {
            byKey[keyOf(s)] = s;
            columnsAll[classify(s, serverInfos)].push(s);
        }
        for (const c of COLUMNS) {
            columnsAll[c] = sortColumn(columnsAll[c], c);
        }
        const inFilter = (s) => {
            if (uiState.project !== "all" && (s.projectId || s.directory || "") !== uiState.project) {
                return false;
            }
            if (query !== "" && String(s.title || "").toLowerCase().indexOf(query) < 0) {
                return false;
            }
            return true;
        };
        const columns = {};
        for (const c of COLUMNS) {
            columns[c] = columnsAll[c].filter(inFilter);
        }
        return {
            roots,
            byKey,
            childrenCount,
            serverInfos,
            multiServer: Object.keys(serverIds).length > 1,
            groups: groupList,
            columnsAll,
            columns,
            query,
        };
    }

    function modelSignature(model) {
        const parts = [];
        for (const s of model.roots) {
            parts.push(`${keyOf(s)}=${s.status || ""}:${s.updated || 0}:${s.messagesVersion || 0}`);
        }
        return parts.join(";");
    }

    // --- Enrichment (pending requests + todos), cached per session version token ---

    function enrichToken(s) {
        return `${s.status || ""}:${s.updated || 0}:${s.messagesVersion || 0}`;
    }

    async function fetchPending(s) {
        let permission = null;
        let form = null;
        try {
            const res = await Server.RequestAsync("GET", `/api/session/${s.id}/permission`, null, { server: s.serverId });
            if (res && res.ok) {
                for (const raw of listOf(res.json)) {
                    const parsed = parsePermission(raw);
                    if (parsed) {
                        permission = parsed;
                        break;
                    }
                }
            }
        } catch {
            // Degraded: the card falls back to its generic waiting line.
        }
        try {
            const res = await Server.RequestAsync("GET", `/api/session/${s.id}/form`, null, { server: s.serverId });
            if (res && res.ok) {
                for (const raw of listOf(res.json)) {
                    const parsed = parseForm(raw);
                    if (parsed) {
                        form = parsed;
                        break;
                    }
                }
            }
        } catch {
            // Degraded as above.
        }
        return { permission, form };
    }

    async function fetchTodos(s) {
        let cursor = null;
        for (let page = 0; page < 3; page += 1) {
            const path =
                cursor == null
                    ? `/api/session/${s.id}/message?limit=100&order=desc`
                    : `/api/session/${s.id}/message?limit=100&cursor=${Server.EncodeUri(cursor)}`;
            let res = null;
            try {
                res = await Server.RequestAsync("GET", path, null, { server: s.serverId });
            } catch {
                return null;
            }
            if (!res || !res.ok) {
                return null;
            }
            const found = parseTodos(listOf(res.json));
            if (found) {
                return found;
            }
            const next = res.json && res.json.cursor && typeof res.json.cursor.next === "string" ? res.json.cursor.next : null;
            if (next == null || next === "") {
                return null;
            }
            cursor = next;
        }
        return null;
    }

    function syncEnrichment() {
        let roots = [];
        try {
            roots = (Sessions.List({ server: "*" }) || []).filter((s) => !s.parentId);
        } catch {
            return;
        }
        const waiting = roots.filter((s) => s.status === "waiting-permission" || s.status === "waiting-question");
        const busy = roots.filter((s) => (s.status || (s.busy ? "busy" : "")) === "busy");
        busy.sort((a, b) => (b.updated || 0) - (a.updated || 0));
        // Waiting cards first, then the freshest working ones; the rest enrich when they
        // next change or when a later sync finds budget. The cap bounds per-open fan-out.
        const candidates = [...waiting, ...busy].slice(0, 12);
        for (const s of candidates) {
            const key = keyOf(s);
            const token = enrichToken(s);
            if (inflight[key] != null || (enriched[key] && enriched[key].token === token)) {
                continue;
            }
            inflight[key] = token;
            const session = s;
            task.spawn(async () => {
                let patch = {};
                if (session.status === "waiting-permission" || session.status === "waiting-question") {
                    patch = await fetchPending(session);
                } else {
                    patch = { todos: await fetchTodos(session) };
                }
                delete inflight[key];
                enriched[key] = { token, todos: null, permission: null, form: null, ...patch };
                enrichVersion += 1;
                refresh();
            });
        }
    }

    function cachedFor(s) {
        const hit = enriched[keyOf(s)];
        return hit && hit.token === enrichToken(s) ? hit : null;
    }

    // --- Actions ---

    function toastError(res) {
        const detail = res && res.error ? String(res.error).trim() : "";
        if (detail !== "") {
            Toast.Error(I18n.T("actionFailed"), detail);
        } else {
            Toast.Error(I18n.T("actionFailed"));
        }
    }

    function runAction(actionKey, work) {
        if (busyActions[actionKey]) {
            return;
        }
        busyActions[actionKey] = true;
        refresh();
        task.spawn(async () => {
            try {
                await work();
            } catch {
                Toast.Error(I18n.T("actionFailed"));
            } finally {
                delete busyActions[actionKey];
                enrichVersion += 1;
                refresh();
                syncEnrichment();
            }
        });
    }

    async function confirm(spec) {
        try {
            return await Dialog.ConfirmAsync(spec);
        } catch {
            return false;
        }
    }

    function sessionTitle(s) {
        return s.title && s.title !== "" ? s.title : I18n.T("untitled");
    }

    function openSession(s) {
        setOpen(false);
        try {
            Tabs.Open({ server: s.serverId || "local", sessionId: s.id, focus: true });
        } catch {
            Toast.Error(I18n.T("actionFailed"));
        }
    }

    function replyPermission(s, decision) {
        const hit = cachedFor(s);
        const pending = hit && hit.permission ? hit.permission : null;
        if (!pending) {
            Toast.Error(I18n.T("actionFailed"));
            return;
        }
        const blocked = busyActions[`perm:${keyOf(s)}`];
        if (blocked) {
            return;
        }
        if (decision === "once") {
            runAction(`perm:${keyOf(s)}`, async () => {
                const summary = pendingSummary(pending);
                const ok = await confirm({
                    title: I18n.T("confirm.approve.title"),
                    body: summary !== "" ? summary : undefined,
                    confirmLabel: I18n.T("approveOnce"),
                });
                if (!ok) {
                    return;
                }
                const res = await Server.RequestAsync(
                    "POST",
                    `/api/session/${s.id}/permission/${Server.EncodeUri(pending.id)}/reply`,
                    { decision: "once" },
                    { server: s.serverId }
                );
                if (res && res.ok) {
                    Toast.Success(I18n.T("toast.approved"));
                } else {
                    toastError(res);
                }
            });
            return;
        }
        runAction(`perm:${keyOf(s)}`, async () => {
            const res = await Server.RequestAsync(
                "POST",
                `/api/session/${s.id}/permission/${Server.EncodeUri(pending.id)}/reply`,
                { decision: "reject" },
                { server: s.serverId }
            );
            if (res && res.ok) {
                Toast.Success(I18n.T("toast.denied"));
            } else {
                toastError(res);
            }
        });
    }

    function replyForm(s, answer) {
        const hit = cachedFor(s);
        const form = hit && hit.form ? hit.form : null;
        if (!form) {
            Toast.Error(I18n.T("actionFailed"));
            return;
        }
        runAction(`form:${keyOf(s)}`, async () => {
            const res = await Server.RequestAsync(
                "POST",
                `/api/session/${s.id}/form/${Server.EncodeUri(form.id)}/reply`,
                { answer },
                { server: s.serverId }
            );
            if (res && res.ok) {
                Toast.Success(I18n.T("toast.answered"));
            } else {
                toastError(res);
            }
        });
    }

    function stopSession(s) {
        runAction(`stop:${keyOf(s)}`, async () => {
            const ok = await confirm({
                title: I18n.T("confirm.stop.title"),
                body: sessionTitle(s),
                confirmLabel: I18n.T("stop"),
                destructive: true,
            });
            if (!ok) {
                return;
            }
            const res = await Server.RequestAsync("POST", `/api/session/${s.id}/interrupt?resume=true`, null, {
                server: s.serverId,
            });
            if (res && res.ok) {
                Toast.Success(I18n.T("toast.stopped"));
            } else {
                toastError(res);
            }
        });
    }

    function archiveSession(s) {
        runAction(`archive:${keyOf(s)}`, async () => {
            const ok = await confirm({
                title: I18n.T("confirm.archive.title"),
                body: sessionTitle(s),
                confirmLabel: I18n.T("archive"),
                destructive: true,
            });
            if (!ok) {
                return;
            }
            const res = await Server.RequestAsync("PATCH", `/api/session/${s.id}`, { archived: true }, { server: s.serverId });
            if (res && res.ok) {
                Toast.Success(I18n.T("toast.archived"));
            } else {
                toastError(res);
            }
        });
    }

    // --- Manual order (drag + menu moves share one rewrite) ---

    function rewriteOrder(model, column, keys) {
        const inColumn = {};
        for (const s of model.columnsAll[column]) {
            inColumn[keyOf(s)] = true;
        }
        const rest = orderKeys().filter((k) => !inColumn[k]);
        orderStore.Set({ keys: [...rest, ...keys] });
    }

    function moveSession(model, s, where) {
        const column = classify(s, model.serverInfos);
        const seq = model.columnsAll[column].map(keyOf);
        const from = seq.indexOf(keyOf(s));
        if (from < 0) {
            return;
        }
        seq.splice(from, 1);
        let to = from;
        if (where === "top") {
            to = 0;
        } else if (where === "up") {
            to = Math.max(0, from - 1);
        } else if (where === "down") {
            to = Math.min(seq.length, from + 1);
        }
        seq.splice(to, 0, keyOf(s));
        rewriteOrder(model, column, seq);
        refresh();
    }

    function onDrop(model, target, column, event) {
        const data = event && typeof event.data === "string" ? event.data : "";
        const dragged = model.byKey[data];
        if (!dragged || keyOf(dragged) === keyOf(target)) {
            return;
        }
        if (classify(dragged, model.serverInfos) !== column) {
            Toast.Info(I18n.T("hint.reorder"));
            return;
        }
        const seq = model.columnsAll[column].map(keyOf);
        const from = seq.indexOf(data);
        if (from < 0) {
            return;
        }
        seq.splice(from, 1);
        let to = seq.indexOf(keyOf(target));
        if (event && event.placement === "after") {
            to += 1;
        }
        if (to < 0) {
            to = seq.length;
        }
        seq.splice(to, 0, data);
        rewriteOrder(model, column, seq);
        refresh();
    }

    function openOverflowMenu(view, model, s, anchorKey) {
        const column = classify(s, model.serverInfos);
        const seq = model.columnsAll[column].map(keyOf);
        const idx = seq.indexOf(keyOf(s));
        const items = [
            { id: "open", title: I18n.T("open") },
            { id: "top", title: I18n.T("moveTop"), enabled: idx > 0 },
            { id: "up", title: I18n.T("moveUp"), enabled: idx > 0 },
            { id: "down", title: I18n.T("moveDown"), enabled: idx >= 0 && idx < seq.length - 1 },
        ];
        if ((column === "idle" || column === "error") && column !== "offline") {
            items.push({ id: "archive", title: I18n.T("archive"), danger: true });
        }
        task.spawn(async () => {
            let picked = null;
            try {
                picked = await Menu.OpenAsync({ anchorKey, label: sessionTitle(s), items });
            } catch {
                picked = null;
            }
            if (picked === "open") {
                openSession(s);
            } else if (picked === "top" || picked === "up" || picked === "down") {
                moveSession(buildModel(), s, picked);
            } else if (picked === "archive") {
                archiveSession(s);
            }
        });
    }

    // --- Open/close + minute tick ---

    function cancelTick() {
        if (tickHandle != null) {
            try {
                task.cancel(tickHandle);
            } catch {
                // Already settled.
            }
            tickHandle = null;
        }
    }

    function scheduleTick() {
        cancelTick();
        if (!uiState.open) {
            return;
        }
        const waitMs = 60000 - (System.Now() % 60000) || 60000;
        tickHandle = task.delay(Math.max(1, waitMs / 1000), () => {
            tickHandle = null;
            if (uiState.open) {
                refresh();
                scheduleTick();
            }
        });
    }

    function setOpen(open) {
        if (uiState.open === open) {
            return;
        }
        uiState.open = open;
        if (open) {
            syncEnrichment();
            scheduleTick();
            refresh();
            task.defer(() => {
                try {
                    searchEditor.Focus();
                } catch {
                    // Focus is best-effort.
                }
            });
        } else {
            cancelTick();
            refresh();
        }
    }

    // --- Formatting ---

    function relTime(ts) {
        if (!ts) {
            return "";
        }
        const diff = Math.max(0, System.Now() - ts);
        const mins = Math.floor(diff / 60000);
        if (mins < 1) {
            return I18n.T("ago.now");
        }
        if (mins < 60) {
            return I18n.T("ago.minutes", { count: I18n.Number(mins) });
        }
        const hours = Math.floor(mins / 60);
        if (hours < 24) {
            return I18n.T("ago.hours", { count: I18n.Number(hours) });
        }
        return I18n.T("ago.days", { count: I18n.Number(Math.floor(hours / 24)) });
    }

    function pendingSummary(pending) {
        if (!pending) {
            return "";
        }
        if (pending.kind === "permission") {
            const bits = [];
            if (pending.message) {
                bits.push(pending.message);
            } else if (pending.action) {
                bits.push(pending.action);
            }
            for (const r of pending.resources) {
                bits.push(r);
            }
            for (const line of pending.input.slice(0, 2)) {
                bits.push(line);
            }
            return truncateWords(bits.join(" · "), 180);
        }
        const f = supportedField(pending);
        if (f) {
            return truncateWords(f.description || f.title || pending.title, 180);
        }
        return truncateWords(pending.title, 180);
    }

    function statusLine(model, s, column) {
        const hit = cachedFor(s);
        if (column === "offline") {
            const info = model.serverInfos[s.serverId || "local"];
            return info ? `${info.name} · ${I18n.T("offline.tag")}` : I18n.T("offline.tag");
        }
        if (column === "needs") {
            const pending = hit ? hit.permission || hit.form : null;
            const summary = pendingSummary(pending);
            if (summary !== "") {
                return summary;
            }
            return s.status === "waiting-permission" ? I18n.T("waitingPermission") : I18n.T("waitingQuestion");
        }
        if (column === "working") {
            const todo = hit && hit.todos ? currentTodo(hit.todos) : null;
            return todo ? todo.content : I18n.T("working");
        }
        if (column === "error") {
            return s.lastErrorStatus ? I18n.T("errorStatus", { status: I18n.Number(s.lastErrorStatus) }) : I18n.T("errorGeneric");
        }
        const ago = relTime(s.updated);
        return ago !== "" ? I18n.T("updatedAgo", { time: ago }) : "";
    }

    function footerParts(model, s, column) {
        const parts = [];
        const hit = cachedFor(s);
        if (hit && hit.todos && hit.todos.length > 0) {
            let done = 0;
            for (const t of hit.todos) {
                if (t.status === "completed") {
                    done += 1;
                }
            }
            parts.push(
                I18n.T("steps", { done: I18n.Number(done), total: I18n.Number(hit.todos.length) })
            );
        }
        const kids = model.childrenCount[s.id] || 0;
        if (kids === 1) {
            parts.push(I18n.T("subagents.one", { count: I18n.Number(1) }));
        } else if (kids > 1) {
            parts.push(I18n.T("subagents.other", { count: I18n.Number(kids) }));
        }
        const project = baseName(s.directory);
        if (project !== "") {
            parts.push(project);
        }
        if (model.multiServer) {
            const info = model.serverInfos[s.serverId || "local"];
            if (info) {
                parts.push(info.name);
            }
        }
        if (column === "needs") {
            const ago = relTime(s.updated);
            if (ago !== "") {
                parts.push(I18n.T("waitingFor", { time: ago }));
            }
        }
        return parts.join(" · ");
    }

    // --- Rendering ---

    const TITLE_TEXT = Object.freeze({ size: 13, weight: "semibold", lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
    const LINE_TEXT = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "text-weak", wrap: true });
    const META_TEXT = Object.freeze({ size: 11, weight: "regular", lineHeight: 15, color: "text-faint", truncate: true, shrink: true, minW: 0 });
    const HEAD_TEXT = Object.freeze({ size: 12, weight: "semibold", lineHeight: 16, color: "text-strong" });
    const COUNT_TEXT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", tabular: true });

    function columnDot(column, s) {
        const hit = cachedFor(s);
        let fill = "text-faint";
        if (column === "needs") {
            fill = hit && hit.form && !hit.permission ? "status-info" : "status-warning";
        } else if (column === "error") {
            fill = "status-danger";
        } else if (column === "working") {
            fill = "status-info";
        }
        return ui.box({ key: `dot-${keyOf(s)}`, w: 8, h: 8, radius: 4, fill, shrink: false });
    }

    function formControls(view, s, form) {
        const field = supportedField(form);
        if (field == null) {
            return [ui.text(I18n.T("answerOpen"), { key: `answer-open-${keyOf(s)}`, size: 12, color: "text-faint" })];
        }
        const busy = busyActions[`form:${keyOf(s)}`] === true;
        if (field.type === "boolean") {
            return [
                ui.row({ key: `bool-${keyOf(s)}`, gap: 6, wrap: true }, [
                    ui.button({
                        key: `bool-yes-${keyOf(s)}`,
                        text: I18n.T("yes"),
                        variant: "primary",
                        size: "small",
                        disabled: busy,
                        onPress: view.Handler(() => replyForm(s, { [field.key]: true })),
                    }),
                    ui.button({
                        key: `bool-no-${keyOf(s)}`,
                        text: I18n.T("no"),
                        variant: "outline",
                        size: "small",
                        disabled: busy,
                        onPress: view.Handler(() => replyForm(s, { [field.key]: false })),
                    }),
                ]),
            ];
        }
        if (field.options.length > 0 && field.type !== "number" && field.type !== "integer") {
            const buttons = field.options.slice(0, 6).map((o) =>
                ui.button({
                    key: `opt-${keyOf(s)}-${o.value}`,
                    text: o.label,
                    variant: "outline",
                    size: "small",
                    disabled: busy,
                    onPress: view.Handler(() => replyForm(s, { [field.key]: o.value })),
                })
            );
            return [ui.row({ key: `opts-${keyOf(s)}`, gap: 6, wrap: true }, buttons)];
        }
        const ed = answerEditor(`${keyOf(s)}\n${field.key}`);
        const send = () => {
            const text = ed.Text().trim();
            if (text === "") {
                return;
            }
            if (field.type === "number" || field.type === "integer") {
                const n = Number(text);
                if (!isFinite(n)) {
                    Toast.Error(I18n.T("invalidNumber"));
                    return;
                }
                replyForm(s, { [field.key]: n });
            } else {
                replyForm(s, { [field.key]: text });
            }
        };
        return [
            ui.row({ key: `free-${keyOf(s)}`, gap: 6, align: "center" }, [
                ui.field({
                    key: `free-field-${keyOf(s)}`,
                    editor: ed,
                    placeholder: I18n.T("answerPlaceholder"),
                    label: I18n.T("answerPlaceholder"),
                    grow: 1,
                    minW: 0,
                    onSubmit: view.Handler(send),
                }),
                ui.button({
                    key: `free-send-${keyOf(s)}`,
                    text: I18n.T("send"),
                    variant: "primary",
                    size: "small",
                    disabled: busy,
                    onPress: view.Handler(send),
                }),
            ]),
        ];
    }

    function cardActions(view, s, column) {
        const hit = cachedFor(s);
        if (column === "needs") {
            if (s.status === "waiting-permission") {
                const busy = busyActions[`perm:${keyOf(s)}`] === true;
                return [
                    ui.row({ key: `perm-${keyOf(s)}`, gap: 6, wrap: true }, [
                        ui.button({
                            key: `perm-ok-${keyOf(s)}`,
                            text: I18n.T("approveOnce"),
                            variant: "primary",
                            size: "small",
                            disabled: busy || hit == null || hit.permission == null,
                            onPress: view.Handler(() => replyPermission(s, "once")),
                        }),
                        ui.button({
                            key: `perm-deny-${keyOf(s)}`,
                            text: I18n.T("deny"),
                            variant: "outline",
                            size: "small",
                            disabled: busy || hit == null || hit.permission == null,
                            onPress: view.Handler(() => replyPermission(s, "reject")),
                        }),
                    ]),
                ];
            }
            if (hit && hit.form) {
                return formControls(view, s, hit.form);
            }
            return [];
        }
        if (column === "working") {
            return [
                ui.row({ key: `work-${keyOf(s)}`, gap: 6 }, [
                    ui.button({
                        key: `stop-${keyOf(s)}`,
                        text: I18n.T("stop"),
                        variant: "outline",
                        size: "small",
                        disabled: busyActions[`stop:${keyOf(s)}`] === true,
                        onPress: view.Handler(() => stopSession(s)),
                    }),
                ]),
            ];
        }
        return [];
    }

    function cardNode(view, model, s, column) {
        const key = keyOf(s);
        const footer = footerParts(model, s, column);
        const line = statusLine(model, s, column);
        const anchor = `board-menu-${key}`;
        const body = [
            ui.row({ key: `card-head-${key}`, gap: 8, align: "center", shrink: true, minW: 0 }, [
                columnDot(column, s),
                ui.text(sessionTitle(s), TITLE_TEXT),
                ui.spacer(),
                ui.iconButton({
                    key: anchor,
                    icon: "outline-dots",
                    variant: "ghost-muted",
                    size: "small",
                    label: I18n.T("moreOptions"),
                    help: I18n.T("moreOptions"),
                    onPress: view.Handler(() => openOverflowMenu(view, buildModel(), s, anchor)),
                }),
            ]),
        ];
        if (line !== "") {
            body.push(ui.text(line, LINE_TEXT));
        }
        if (footer !== "") {
            body.push(ui.text(footer, META_TEXT));
        }
        for (const node of cardActions(view, s, column)) {
            body.push(node);
        }
        const card = ui.col(
            {
                key: `card-${key}`,
                role: "button",
                label: sessionTitle(s),
                w: "full",
                pad: 10,
                gap: 6,
                fill: "surface-1",
                radius: 10,
                border: "border-weak",
                hover: "surface-hover",
                onPress: view.Handler(() => openSession(s)),
            },
            body
        );
        if (column === "offline") {
            return card;
        }
        return ui.dropZone(
            {
                key: `drop-${key}`,
                group: DRAG_GROUP,
                onDrop: view.Handler((event) => onDrop(buildModel(), s, column, event)),
            },
            [
                ui.dragItem(
                    { key: `drag-${key}`, group: DRAG_GROUP, data: key, label: truncateWords(sessionTitle(s), 40) },
                    [card]
                ),
            ]
        );
    }

    function columnSection(view, model, column, narrow) {
        const titleKey = `col.${column}`;
        const list = model.columns[column];
        const head = ui.row({ key: `col-head-${column}`, gap: 8, align: "center", px: 2, pb: 8 }, [
            ui.text(I18n.T(titleKey), HEAD_TEXT),
            ui.text(I18n.Number(list.length), COUNT_TEXT),
        ]);
        if (list.length === 0) {
            const empty = ui.col(
                { key: `col-empty-${column}`, w: "full", pad: 10, radius: 10, border: "border-weak" },
                [ui.text(I18n.T("colEmpty"), { size: 12, color: "text-faint" })]
            );
            return narrow
                ? ui.col({ key: `col-${column}`, w: "full", gap: 8 }, [head, empty])
                : ui.col({ key: `col-${column}`, w: 132, shrink: false, gap: 8 }, [head, empty]);
        }
        const cards = ui.col(
            { key: `col-cards-${column}`, w: "full", grow: 1, minH: 0, scrollY: true, gap: 8, pr: 2 },
            list.map((s) => cardNode(view, model, s, column))
        );
        return narrow
            ? ui.col({ key: `col-${column}`, w: "full", gap: 8 }, [head, ui.col({ key: `col-stack-${column}`, w: "full", gap: 8 }, list.map((s) => cardNode(view, model, s, column)))])
            : ui.col({ key: `col-${column}`, grow: 1, minW: 220, h: "full", minH: 0 }, [head, cards]);
    }

    function buildBoard(view) {
        const model = buildModel();
        const narrow = Layout.Narrow();
        const header = ui.row({ key: "board-header", gap: 10, align: "center" }, [
            ui.text(I18n.T("title"), { size: 17, weight: "semibold", lineHeight: 22, color: "text-strong" }),
            ui.text(I18n.Number(model.roots.length), COUNT_TEXT),
            ui.spacer(),
            ui.button({
                key: "board-close",
                text: I18n.T("close"),
                variant: "outline",
                size: "small",
                onPress: view.Handler(() => setOpen(false)),
            }),
        ]);

        const query = searchEditor.Text();
        const chips = [
            ui.button({
                key: "chip-all",
                text: I18n.T("chipAll"),
                variant: uiState.project === "all" ? "primary" : "outline",
                size: "small",
                onPress: view.Handler(() => {
                    uiState.project = "all";
                    refresh();
                }),
            }),
        ];
        for (const g of model.groups) {
            const gk = g.key;
            chips.push(
                ui.button({
                    key: `chip-${gk}`,
                    text: `${g.label} · ${I18n.Number(g.count)}`,
                    variant: uiState.project === gk ? "primary" : "outline",
                    size: "small",
                    onPress: view.Handler(() => {
                        uiState.project = gk;
                        refresh();
                    }),
                })
            );
        }
        const filters = ui.row({ key: "board-filters", gap: 8, align: "center", wrap: true }, [
            ui.field({
                key: "board-search",
                editor: searchEditor,
                placeholder: I18n.T("searchPlaceholder"),
                label: I18n.T("searchPlaceholder"),
                icon: "magnifying-glass",
                clearable: query !== "",
                keys: ["Escape"],
                w: 260,
                shrink: true,
            }),
            ...chips,
        ]);

        let body;
        if (model.roots.length === 0) {
            body = ui.col({ key: "board-empty", w: "full", grow: 1, align: "center", justify: "center", gap: 10, px: 24 }, [
                ui.text(I18n.T("empty.title"), { size: 16, weight: "semibold", color: "text-strong" }),
                ui.text(I18n.T("empty.body"), { size: 13, color: "text-weak", wrap: true }),
                ui.button({
                    key: "board-empty-home",
                    text: I18n.T("empty.home"),
                    variant: "outline",
                    size: "small",
                    onPress: view.Handler(() => {
                        setOpen(false);
                        try {
                            Commands.Run("home");
                        } catch {
                            // No home route in this window; closing the board is enough.
                        }
                    }),
                }),
            ]);
        } else if (COLUMNS.every((c) => model.columns[c].length === 0)) {
            body = ui.col({ key: "board-nomatch", w: "full", grow: 1, align: "center", justify: "center", gap: 10, px: 24 }, [
                ui.text(`${I18n.T("nomatch.title")} “${model.query}”`, { size: 15, weight: "semibold", color: "text-strong" }),
                ui.button({
                    key: "board-nomatch-clear",
                    text: I18n.T("nomatch.clear"),
                    variant: "outline",
                    size: "small",
                    onPress: view.Handler(() => {
                        uiState.project = "all";
                        searchEditor.SetText("");
                        refresh();
                    }),
                }),
            ]);
        } else if (narrow) {
            body = ui.col(
                { key: "board-columns", w: "full", grow: 1, minH: 0, scrollY: true, gap: 20, pr: 2 },
                COLUMNS.map((c) => columnSection(view, model, c, true))
            );
        } else {
            body = ui.row(
                { key: "board-columns", w: "full", grow: 1, minH: 0, gap: 12, align: "start" },
                COLUMNS.map((c) => columnSection(view, model, c, false))
            );
        }

        const parts = [header, filters];
        if (model.columns.offline.length > 0) {
            parts.push(ui.text(I18n.T("offline.note"), { key: "board-offline-note", size: 12, color: "text-faint" }));
        }
        parts.push(body);
        return ui.col({ key: "board-root", role: "region", label: I18n.T("title"), w: "full", h: "full", fill: "bg-base", pad: 16, gap: 12 }, parts);
    }

    function boardVersion(model) {
        return [
            String(changed.Version()),
            String(enrichVersion),
            String(orderStore.Version()),
            String(searchEditor.Version()),
            uiState.project,
            Layout.Narrow() ? "narrow" : "wide",
            Theme.Current().id,
            Theme.IsDark() ? "dark" : "light",
            I18n.Locale().id,
            String(Math.floor(System.Now() / 60000)),
            modelSignature(model),
        ].join(":");
    }

    // --- Sidebar mini-list + overlay slots + toggle command ---

    ctx.AddSlot({
        id: "needs",
        at: "sidebar.section",
        render: (v) => {
            const model = buildModel();
            const attention = [...model.columnsAll.needs, ...model.columnsAll.error];
            if (attention.length === 0) {
                return null;
            }
            const version = `${changed.Version()}:${enrichVersion}:${I18n.Locale().id}:${Theme.Current().id}:${modelSignature(model)}`;
            return v.Memo(
                "board-sidebar",
                version,
                () => {
                    const rows = attention.slice(0, 5).map((s) =>
                        ui.row(
                            {
                                key: `side-${keyOf(s)}`,
                                role: "button",
                                label: sessionTitle(s),
                                gap: 8,
                                align: "center",
                                w: "full",
                                px: 6,
                                py: 4,
                                radius: 6,
                                hover: "surface-hover",
                                onPress: v.Handler(() => openSession(s)),
                            },
                            [
                                columnDot(classify(s, model.serverInfos), s),
                                ui.text(sessionTitle(s), { size: 12, weight: "regular", color: "text-strong", truncate: true, shrink: true, minW: 0 }),
                            ]
                        )
                    );
                    if (attention.length > 5) {
                        rows.push(
                            ui.text(I18n.T("sidebar.more", { count: I18n.Number(attention.length - 5) }), {
                                key: "side-more",
                                size: 12,
                                color: "text-faint",
                                px: 6,
                            })
                        );
                    }
                    return ui.col({ key: "board-sidebar", w: "full", gap: 2, pt: 8, pb: 4 }, [
                        ui.row({ key: "side-head", gap: 8, align: "center", px: 6, pb: 4 }, [
                            ui.text(I18n.T("sidebar.title"), HEAD_TEXT),
                            ui.text(I18n.Number(attention.length), COUNT_TEXT),
                            ui.spacer(),
                            ui.button({
                                key: "side-board",
                                text: I18n.T("sidebar.board"),
                                variant: "outline",
                                size: "small",
                                onPress: v.Handler(() => setOpen(true)),
                            }),
                        ]),
                        ...rows,
                    ]);
                }
            );
        },
    });

    ctx.AddSlot({
        id: "main",
        at: "window.overlay",
        render: (v) => {
            if (!uiState.open) {
                return null;
            }
            const model = buildModel();
            return v.Memo("board-overlay", boardVersion(model), () => buildBoard(v));
        },
    });

    ctx.AddCommand({
        id: "toggle",
        title: I18n.T("command.open"),
        description: I18n.T("description"),
        group: I18n.T("category.view"),
        section: "general",
        run: () => {
            setOpen(!uiState.open);
            return null;
        },
    });
});