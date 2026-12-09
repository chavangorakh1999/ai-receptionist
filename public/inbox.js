// Staff inbox. Everything customers wrote is shown with textContent, never as HTML.
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const state = { view: "needs_person", selected: null, me: null, events: null };
  const CHANNELS = { whatsapp: "WhatsApp", sms: "SMS", chat: "Chat", voice: "Phone call", web: "Browser call" };

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: options.body ? { "content-type": "application/json" } : {},
      credentials: "same-origin",
    });
    if (res.status === 401 && path !== "/api/inbox/login") {
      showLogin();
      throw new Error("Signed out");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c) node.append(c);
    return node;
  }

  const who = (c) => {
    const id = c.callerId || "Unknown";
    const shown = id.startsWith("phone:") ? id.slice(6) : id.replace(/^(web|chat):/, "");
    return c.memberName ? `${c.memberName} · ${shown}` : shown;
  };
  const when = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
  };

  // ------------------------------------------------------------------ sign-in
  function showLogin() {
    $("#app").classList.remove("on");
    $("#login").style.display = "grid";
    state.events?.close();
    state.events = null;
  }

  $("#login").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#loginError").textContent = "";
    try {
      const { name } = await api("/api/inbox/login", { method: "POST", body: JSON.stringify({ name: $("#name").value, password: $("#password").value }) });
      localStorage.setItem("inboxName", name);
      $("#password").value = "";
      start(name);
    } catch (err) {
      $("#loginError").textContent = err.message;
    }
  });
  $("#logout").addEventListener("click", async () => {
    await api("/api/inbox/logout", { method: "POST" }).catch(() => {});
    showLogin();
  });

  function start(name) {
    state.me = name;
    $("#me").textContent = name;
    $("#login").style.display = "none";
    $("#app").classList.add("on");
    setView(state.view);
    listen();
  }

  // ------------------------------------------------------------------ list
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => setView(b.dataset.view));

  function setView(view) {
    state.view = view;
    for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
    loadList();
  }

  async function loadList() {
    const list = $("#list");
    let data;
    try {
      data = await api(`/api/inbox/conversations?view=${state.view}`);
    } catch (err) {
      if (err.message !== "Signed out") list.replaceChildren(el("div", { class: "empty error", text: err.message }));
      return;
    }
    const flagged = data.conversations.filter((c) => c.handoff === "requested").length;
    document.title = flagged ? `(${flagged}) Receptionist — staff inbox` : "Receptionist — staff inbox";
    if (!data.conversations.length) {
      const empty = { needs_person: "Nobody is waiting for a person.", open: "No open conversations.", all: "No conversations yet." }[state.view];
      list.replaceChildren(el("div", { class: "empty", text: empty }));
      return;
    }
    list.replaceChildren(
      ...data.conversations.map((c) => {
        const preview = c.lastMessage ? `${c.lastMessage.role === "user" ? "" : "↪ "}${c.lastMessage.content}` : c.firstCallerMessage || "No messages yet";
        const item = el(
          "button",
          { class: `item${c.handoff === "requested" ? " flagged" : ""}`, type: "button", "aria-current": String(c.id === state.selected), onclick: () => select(c.id) },
          el("div", { class: "row" }, el("span", { class: "who", text: who(c) }), el("span", { class: "time", text: when(c.updatedAt || c.startedAt) })),
          el("div", { class: "preview", text: preview }),
          el(
            "div",
            { class: "badges" },
            el("span", { class: "badge", text: CHANNELS[c.channel] || c.channel }),
            c.live ? el("span", { class: "badge live", text: "Live" }) : null,
            c.handoff === "requested" ? el("span", { class: "badge flag", text: "Needs a person" }) : null,
            c.handoff === "staff" ? el("span", { class: "badge staff", text: "Staff replying" }) : null,
          ),
        );
        if (c.handoffReason && c.handoff === "requested") item.title = c.handoffReason;
        return item;
      }),
    );
  }

  // ------------------------------------------------------------------ detail
  async function select(id) {
    state.selected = id;
    $("#layout").classList.add("detail-open");
    for (const i of document.querySelectorAll(".item")) i.setAttribute("aria-current", "false");
    await loadDetail();
    loadList();
  }

  async function loadDetail() {
    const id = state.selected;
    if (!id) return;
    let c;
    try {
      c = await api(`/api/inbox/conversations/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err.message !== "Signed out") $("#detail").replaceChildren(el("div", { id: "placeholder", class: "error", text: err.message }));
      return;
    }
    if (state.selected !== id) return;
    const keepDraft = $("#reply textarea")?.value || "";
    const frag = $("#detailTemplate").content.cloneNode(true);
    $(".dwho", frag).textContent = who(c);
    const status = c.live ? (c.channel === "voice" || c.channel === "web" ? "live call" : "open") : `ended${c.endReason ? ` (${c.endReason})` : ""}`;
    $(".dmeta", frag).textContent = `${CHANNELS[c.channel] || c.channel} · started ${new Date(c.startedAt).toLocaleString()} · ${status}`;
    const back = $(".back", frag);
    back.hidden = !window.matchMedia("(max-width: 760px)").matches;
    back.addEventListener("click", () => {
      state.selected = null;
      $("#layout").classList.remove("detail-open");
    });

    const isText = ["whatsapp", "sms", "chat"].includes(c.channel);
    const mine = c.handoff === "staff";
    const takeover = $(".takeover", frag);
    const release = $(".release", frag);
    const clear = $(".clear", frag);
    takeover.hidden = !isText || mine || !c.canReply;
    release.hidden = !mine;
    clear.hidden = c.handoff !== "requested";
    takeover.addEventListener("click", () => act(takeover, `/api/inbox/conversations/${encodeURIComponent(c.id)}/takeover`));
    release.addEventListener("click", () => act(release, `/api/inbox/conversations/${encodeURIComponent(c.id)}/release`));
    clear.addEventListener("click", () => act(clear, `/api/inbox/conversations/${encodeURIComponent(c.id)}/release`));

    const flagbar = $("#flagbar", frag);
    if (c.handoff === "requested") {
      flagbar.classList.add("on");
      flagbar.textContent = `The agent asked for a person${c.handoffReason ? `: ${c.handoffReason}` : "."}${isText ? "" : " Call them back."}`;
    } else if (mine) {
      flagbar.classList.add("on");
      flagbar.textContent = `${c.staff || "Staff"} is replying. The agent stays quiet until you hand it back.`;
    }

    const transcript = $("#transcript", frag);
    for (const m of c.transcript) {
      if (m.role === "system") {
        transcript.append(el("div", { class: "msg system", text: m.content }));
        continue;
      }
      const cls = m.staff ? "staff" : m.role;
      const label = m.role === "user" ? "Customer" : m.staff ? m.staff : "Agent";
      transcript.append(el("div", { class: `msg ${cls}` }, el("span", { class: "by", text: label }), document.createTextNode(m.content)));
    }
    if (!c.transcript.length) transcript.append(el("div", { class: "msg system", text: "Nothing said yet." }));
    if (c.toolExecutions?.length) {
      const pre = el("pre", { text: c.toolExecutions.map((t) => `${t.tool} → ${t.status}${t.write ? " (changed something)" : ""}\n  ${JSON.stringify(t.args)}`).join("\n") });
      transcript.append(el("details", { class: "tools" }, el("summary", { text: `Tools used (${c.toolExecutions.length})` }), pre));
    }

    const bottom = $(".bottom", frag);
    if (isText && c.canReply) {
      const box = el("textarea", { rows: "1", placeholder: mine ? "Reply to the customer…" : "Reply (this takes over from the agent)…", "aria-label": "Reply" });
      box.value = keepDraft;
      const send = el("button", { class: "primary", type: "submit", text: "Send" });
      const form = el("form", { id: "reply" }, box, send);
      box.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          form.requestSubmit();
        }
      });
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const text = box.value.trim();
        if (!text) return;
        send.disabled = true;
        try {
          const { conversationId } = await api(`/api/inbox/conversations/${encodeURIComponent(c.id)}/reply`, { method: "POST", body: JSON.stringify({ text }) });
          box.value = "";
          state.selected = conversationId;
          await loadDetail();
          loadList();
        } catch (err) {
          alert(err.message);
        } finally {
          send.disabled = false;
        }
      });
      bottom.replaceWith(form);
    } else {
      const note = isText
        ? "Replies need a sending channel set up (see docs/integrations.md, Staff inbox)."
        : c.live
          ? "Live call: the transcript updates as it goes. Calls can't be answered from here."
          : "To follow up, call the customer back.";
      bottom.replaceWith(el("div", { id: "replynote", text: note }));
    }

    const atBottom = (() => {
      const t = $("#transcript");
      return !t || t.scrollHeight - t.scrollTop - t.clientHeight < 40;
    })();
    $("#detail").replaceChildren(frag);
    if (atBottom) $("#transcript").scrollTop = $("#transcript").scrollHeight;
  }

  async function act(button, path) {
    button.disabled = true;
    try {
      const res = await api(path, { method: "POST" });
      if (res.conversationId) state.selected = res.conversationId;
      await loadDetail();
      loadList();
    } catch (err) {
      alert(err.message);
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ live updates
  function listen() {
    state.events?.close();
    const events = new EventSource("/api/inbox/events");
    state.events = events;
    let listTimer;
    let detailTimer;
    events.onmessage = (e) => {
      const { id } = JSON.parse(e.data);
      clearTimeout(listTimer);
      listTimer = setTimeout(loadList, 300);
      if (id === state.selected) {
        clearTimeout(detailTimer);
        detailTimer = setTimeout(loadDetail, 200);
      }
    };
    events.onerror = () => {
      // The browser reconnects by itself; if the session expired, the next request shows sign-in.
      if (events.readyState === EventSource.CLOSED) api("/api/inbox/me").catch(() => {});
    };
  }

  // Already signed in?
  api("/api/inbox/me")
    .then(({ name }) => start(name))
    .catch(() => {
      $("#name").value = localStorage.getItem("inboxName") || "";
      showLogin();
    });
})();
