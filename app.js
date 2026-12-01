(function () {
  "use strict";

  // =====================================================================
  // 1) CONFIG now lives in config.js (so app updates never overwrite your keys)
  // =====================================================================
  const CFG = window.HANDLE_CONFIG || {};
  const SUPABASE_URL = String(CFG.SUPABASE_URL || "").trim().replace(/\/rest\/v1\/?$/, "").replace(/\/+$/, "");
  const SUPABASE_KEY = String(CFG.SUPABASE_KEY || "").trim();

  const CONFIGURED = /^https:\/\/.+\.supabase\.co$/.test(SUPABASE_URL) &&
                     SUPABASE_KEY.length > 20 && !/^PASTE/.test(SUPABASE_KEY) && !!window.supabase;
  const sb = CONFIGURED ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;

  const $ = id => document.getElementById(id);

  const CATEGORIES = [
    "Plumbing", "Electrical", "Carpentry", "Cleaning", "Tutoring",
    "Beauty & Wellness", "Tech Support", "Events Staffing", "Automotive", "Gardening"
  ];
  const EMOJI_OPTIONS = ["🛠️", "🔧", "💡", "🧰", "🏠", "🚿", "🎨", "🧹", "📐", "🌱", "🚗", "📷"];
  const DEFAULT_TAGLINE = "Add a tagline about what you do";
  const DEFAULT_BIO = "Tell customers about your experience and what makes you reliable.";

  // ---------- STATE ----------
  let currentAccount = null;   // { id, email, name, picture }
  let myProfile = null;        // row from public.profiles
  let listings = [];           // normalized active listings (shared marketplace)
  let ratingMap = {};          // worker_id -> { sum, n }
  let portfolioOwners = new Set();
  let bootedUserId = null;
  let lastResultCount = 0;
  let currentView = "login";

  // ---------- HELPERS ----------
  function escapeHtml(str) {
    const d = document.createElement("div");
    d.textContent = str == null ? "" : String(str);
    return d.innerHTML;
  }
  function initials(name) {
    return String(name || "?").split(" ").filter(Boolean).map(p => p[0]).join("").slice(0, 2).toUpperCase() || "?";
  }
  function formatTime(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  function aiNum(r) {
    const m = String(r).replace(/,/g, "").match(/\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }
  function errText(e) {
    return (e && (e.message || e.error_description)) ? (e.message || e.error_description) : "Something went wrong. Please try again.";
  }
  function normalizePhone(v) {
    let d = String(v).replace(/[^\d+]/g, "");
    if (/^\+?639\d{9}$/.test(d)) d = "0" + d.replace(/^\+?63/, "");
    return /^09\d{9}$/.test(d) ? d : null;
  }

  // Fire-and-forget analytics. Never blocks the UI, never throws.
  function track(event, props) {
    if (!sb) return;
    try {
      sb.from("events")
        .insert({ user_id: currentAccount ? currentAccount.id : null, event: event, props: props || {} })
        .then(function () {}, function () {});
    } catch (e) { /* ignore */ }
  }

  // ---------- ROLE / NAVIGATION ----------
  const views = ["login", "home", "browse", "post", "requests", "worker-profile", "assistant"];

  function currentRole() { return myProfile ? myProfile.role : null; }

  function applyRoleToBody() {
    const role = currentRole();
    document.body.classList.remove("role-none", "role-customer", "role-worker", "signed-in");
    document.body.classList.add(role ? "role-" + role : "role-none");
    if (currentAccount) document.body.classList.add("signed-in");
  }

  function showView(name) {
    const role = currentRole();
    const workerOnly = ["worker-profile", "post"];
    const customerOnly = ["home", "assistant"];
    if (!currentAccount || !role) name = "login";
    else {
      if (workerOnly.includes(name) && role !== "worker") name = "browse";
      if (customerOnly.includes(name) && role === "worker") name = "worker-profile";
    }

    views.forEach(v => {
      const el = $("view-" + v);
      if (el) el.hidden = (v !== name);
    });
    window.scrollTo({ top: 0, behavior: "smooth" });

    currentView = name;

    // highlight the active tab (bottom bar on phones, top nav on desktop)
    document.querySelectorAll(".bottom-nav [data-nav], .main-nav [data-nav]").forEach(b => {
      b.classList.toggle("is-active", b.getAttribute("data-nav") === name);
    });

    if (name !== "login") track("page_view", { view: name });

    if (name === "browse") { renderListings(); loadListings().then(renderListings); }
    if (name === "home" || name === "assistant") loadListings().then(refreshHomeStats);
    if (name === "requests") renderRequests();
    if (name === "worker-profile") renderWorkerProfile();
    if (name === "post") { loadListings().then(populateCategoryDatalist); prefillPhone(); }
  }

  document.querySelectorAll("[data-nav]").forEach(el => {
    el.addEventListener("click", (e) => {
      e.preventDefault();
      showView(el.getAttribute("data-nav"));
    });
  });

  $("logo-link").addEventListener("click", (e) => {
    e.preventDefault();
    showView(homeFor(currentRole()));
  });

  function homeFor(role) {
    return role === "worker" ? "worker-profile" : role === "customer" ? "home" : "login";
  }

  // ---------- AUTH (Google via Supabase) ----------
  function setLoginMessage(html) {
    const c = $("google-signin-container");
    c.innerHTML = html;
  }

  function initLoginUI() {
    if (!CONFIGURED) {
      setLoginMessage('<div class="config-warning"><b>Setup needed.</b> Open config.js and paste your Supabase Project URL and publishable key. Also check that config.js was uploaded next to index.html and that the Supabase script loaded (no ad blocker, and you are online).</div>');
      return false;
    }
    setLoginMessage('<button type="button" class="ai-btn" id="google-btn">Continue with Google</button>');
    $("google-btn").onclick = async function () {
      const { error } = await sb.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: window.location.origin + window.location.pathname }
      });
      if (error) alert("Sign-in failed: " + errText(error));
    };
    return true;
  }

  async function loadMyProfile() {
    // The profile row is created by a database trigger at first sign-in. Retry briefly just in case.
    for (let i = 0; i < 4; i++) {
      const { data, error } = await sb.from("profiles").select("*").eq("id", currentAccount.id).maybeSingle();
      if (error) { console.error(error); }
      if (data) return data;
      await new Promise(r => setTimeout(r, 500));
    }
    return null;
  }

  async function handleSession(session) {
    if (!session) {
      currentAccount = null; myProfile = null; bootedUserId = null;
      listings = []; closeChatModal();
      $("login-heading").textContent = "Sign in to continue";
      $("login-subtext").textContent = "Sign in with your Google account. Your role and profile are saved to your account.";
      $("role-picker").hidden = true;
      $("role-picker-prompt").hidden = true;
      initLoginUI();
      applyRoleToBody();
      showView("login");
      return;
    }
    if (bootedUserId === session.user.id) return;   // ignore token refreshes / tab refocus
    bootedUserId = session.user.id;

    const u = session.user, md = u.user_metadata || {};
    currentAccount = {
      id: u.id,
      email: u.email,
      name: md.full_name || md.name || (u.email || "").split("@")[0],
      picture: md.avatar_url || md.picture || ""
    };
    myProfile = await loadMyProfile();
    if (!myProfile) {
      bootedUserId = null;
      alert("We couldn't load your profile. Make sure schema.sql was run in Supabase, then reload.");
      return;
    }
    onSignedIn();
  }

  function updateAccountBadge() {
    if (!currentAccount) return;
    $("account-name").textContent = (myProfile && myProfile.name) || currentAccount.name;
    const avatar = $("account-avatar");
    if (currentAccount.picture) { avatar.src = currentAccount.picture; avatar.hidden = false; }
    else avatar.hidden = true;
  }

  function onSignedIn() {
    applyRoleToBody();
    updateAccountBadge();
    const role = currentRole();
    if (role) {
      $("role-picker").hidden = true;
      $("role-picker-prompt").hidden = true;
      track("signed_in", { role: role });
      showView(homeFor(role));
    } else {
      const first = String((myProfile && myProfile.name) || currentAccount.name).split(" ")[0];
      $("login-heading").textContent = "Almost there, " + first + "!";
      $("login-subtext").textContent = "You're signed in with Google. One more step to get started.";
      $("role-picker-prompt").hidden = false;
      $("role-picker").hidden = false;
      showView("login");
    }
  }

  document.querySelectorAll(".login-card").forEach(card => {
    card.addEventListener("click", async () => {
      if (!currentAccount || !myProfile) return;
      const role = card.getAttribute("data-role");
      const { data, error } = await sb.from("profiles").update({ role: role }).eq("id", currentAccount.id).select().single();
      if (error) { alert("Couldn't save your role: " + errText(error)); return; }
      myProfile = data;
      track("role_selected", { role: role });
      onSignedIn();
    });
  });

  $("signout-btn").addEventListener("click", async () => {
    await sb.auth.signOut();
    await handleSession(null);
  });

  // ---------- LISTINGS (shared, from Supabase) ----------
  function normListing(r) {
    return {
      id: r.id,
      ownerId: r.owner_id,
      name: (r.profiles && r.profiles.name) || "Worker",
      category: r.category,
      title: r.title,
      desc: r.descr || "",
      rate: r.rate_text || "",
      location: r.location || ""
    };
  }

  async function loadListings() {
    if (!sb || !currentAccount) return listings;
    const { data, error } = await sb
      .from("listings")
      .select("id, owner_id, category, title, descr, rate_text, location, created_at, profiles(name)")
      .eq("is_active", true)
      .order("created_at", { ascending: false });
    if (error) { console.error(error); return listings; }
    listings = data.map(normListing);

    const [rv, pf] = await Promise.all([
      sb.from("reviews").select("worker_id, rating"),
      sb.from("portfolio_items").select("owner_id")
    ]);
    ratingMap = {};
    (rv.data || []).forEach(r => {
      const m = ratingMap[r.worker_id] || (ratingMap[r.worker_id] = { sum: 0, n: 0 });
      m.sum += r.rating; m.n += 1;
    });
    portfolioOwners = new Set((pf.data || []).map(p => p.owner_id));
    return listings;
  }

  function refreshHomeStats() {
    $("stat-listings").textContent = listings.length;
    $("stat-categories").textContent = new Set(listings.map(l => l.category)).size;
  }

  function allKnownCategories() {
    return [...new Set([...CATEGORIES, ...listings.map(l => l.category)])].sort();
  }

  function populateCategoryDatalist() {
    const dl = $("category-options");
    dl.innerHTML = "";
    allKnownCategories().forEach(cat => {
      const o = document.createElement("option");
      o.value = cat;
      dl.appendChild(o);
    });
  }

  function populateBrowseFilters() {
    const catSelect = $("browse-category");
    const currentCat = catSelect.value;
    catSelect.innerHTML = '<option value="">All categories</option>';
    allKnownCategories().forEach(cat => {
      const o = document.createElement("option");
      o.value = cat; o.textContent = cat;
      catSelect.appendChild(o);
    });
    catSelect.value = currentCat;

    const locSelect = $("browse-location");
    const currentLoc = locSelect.value;
    locSelect.innerHTML = '<option value="">All locations</option>';
    [...new Set(listings.map(l => l.location).filter(Boolean))].sort().forEach(loc => {
      const o = document.createElement("option");
      o.value = loc; o.textContent = loc;
      locSelect.appendChild(o);
    });
    locSelect.value = currentLoc;
  }

  // ---------- HOME ----------
  function initHome() {
    const chipRow = $("hero-chip-row");
    ["Plumbing", "Tutoring", "Cleaning", "Electrical", "Events Staffing"].forEach(cat => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = cat;
      b.addEventListener("click", () => {
        showView("browse");
        $("browse-search").value = "";
        $("browse-category").value = cat;
        renderListings();
        trackSearchSoon();
      });
      chipRow.appendChild(b);
    });

    $("hero-search-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const term = $("hero-search-input").value;
      showView("browse");
      $("browse-search").value = term;
      renderListings();
      trackSearchSoon();
    });
  }

  // ---------- BROWSE ----------
  function renderListings() {
    populateBrowseFilters();
    const grid = $("listing-grid");
    const empty = $("empty-state");
    const countEl = $("result-count");
    const term = $("browse-search").value.trim().toLowerCase();
    const cat = $("browse-category").value;
    const loc = $("browse-location").value;
    const isCustomer = currentRole() === "customer";

    const shown = listings.filter(l => {
      const matchesTerm = !term || (l.title + " " + l.desc + " " + l.name + " " + l.category).toLowerCase().includes(term);
      return matchesTerm && (!cat || l.category === cat) && (!loc || l.location === loc);
    });
    lastResultCount = shown.length;

    grid.innerHTML = "";
    countEl.textContent = shown.length + (shown.length === 1 ? " listing found" : " listings found");
    empty.hidden = shown.length !== 0;

    shown.forEach(l => {
      const card = document.createElement("div");
      card.className = "listing-card";
      card.innerHTML = `
        <span class="listing-cat">${escapeHtml(l.category)}</span>
        <h3>${escapeHtml(l.title)}</h3>
        <p class="listing-meta">${escapeHtml(l.name)} · ${escapeHtml(l.location)}</p>
        <p class="listing-desc">${escapeHtml(l.desc)}</p>
        <div class="listing-foot">
          <span class="listing-rate">${escapeHtml(l.rate)}</span>
          ${isCustomer ? `<button class="contact-btn" data-id="${escapeHtml(l.id)}">Chat now</button>` : ""}
        </div>
      `;
      grid.appendChild(card);
    });

    grid.querySelectorAll(".contact-btn").forEach(btn => {
      btn.addEventListener("click", () => openChat(btn.getAttribute("data-id"), "browse"));
    });
  }

  let searchTimer = null;
  function trackSearchSoon() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const term = $("browse-search").value.trim();
      const cat = $("browse-category").value;
      const loc = $("browse-location").value;
      if (!term && !cat && !loc) return;
      track("search", { term: term, category: cat, location: loc, results: lastResultCount });
    }, 900);
  }

  ["browse-search", "browse-category", "browse-location"].forEach(id => {
    $(id).addEventListener("input", () => { renderListings(); trackSearchSoon(); });
  });

  // ---------- POST A SKILL (worker) ----------
  $("post-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentAccount || currentRole() !== "worker") return;

    const phone = normalizePhone($("f-contact").value);
    if (!phone) { alert("Please enter a valid Philippine mobile number, like 0917 123 4567."); return; }

    let category = $("f-category").value.trim();
    const known = allKnownCategories().find(c => c.toLowerCase() === category.toLowerCase());
    if (known) category = known;

    const rate = $("f-rate").value.trim();
    const unit = rate.match(/\/\s*([A-Za-z]+)/);
    const row = {
      owner_id: currentAccount.id,
      category: category,
      title: $("f-title").value.trim(),
      descr: $("f-desc").value.trim(),
      rate_text: rate,
      rate_value: aiNum(rate),
      rate_unit: unit ? unit[1].toLowerCase() : null,
      location: $("f-location").value.trim()
    };

    const btn = $("post-submit");
    btn.disabled = true;
    const { error } = await sb.from("listings").insert(row);
    if (error) { btn.disabled = false; alert("Couldn't post your skill: " + errText(error)); return; }
    await sb.from("profile_private").upsert({ id: currentAccount.id, phone: phone, updated_at: new Date().toISOString() });
    track("listing_posted", { category: category, location: row.location, rate_value: row.rate_value, rate_unit: row.rate_unit });

    $("post-form").reset();
    btn.disabled = false;
    await loadListings();
    populateCategoryDatalist();
    const note = $("post-confirmation");
    note.hidden = false;
    setTimeout(() => { note.hidden = true; }, 4000);
  });

  // ---------- CHAT (real-time, between a customer and a worker) ----------
  const chat = { thread: null, channel: null, rendered: new Set(), reviewed: false, sent: 0 };

  async function openChat(listingId, source) {
    if (!currentAccount || currentRole() !== "customer") return;
    const l = listings.find(x => x.id === listingId);
    if (!l) { alert("That listing is no longer available."); return; }

    let { data: th, error: selErr } = await sb.from("threads").select("id")
      .eq("listing_id", listingId).eq("customer_id", currentAccount.id).maybeSingle();
    if (selErr) { alert("Couldn't open chat: " + errText(selErr)); return; }

    if (!th) {
      const { data, error } = await sb.from("threads").insert({ listing_id: listingId, source: source || "browse" }).select("id").single();
      if (error) { alert("Couldn't start chat: " + errText(error)); return; }
      th = data;
      track("chat_started", { listing_id: listingId, category: l.category, location: l.location, source: source || "browse" });
    }
    await openThread(th.id);
  }

  async function openThread(threadId) {
    const { data: t, error } = await sb.from("threads")
      .select("*, customer:profiles!threads_customer_id_fkey(name), worker:profiles!threads_worker_id_fkey(name)")
      .eq("id", threadId).single();
    if (error || !t) { alert("Couldn't open that chat: " + errText(error)); return; }

    closeChatChannel();
    chat.thread = t;
    chat.rendered = new Set();
    chat.reviewed = false;
    chat.sent = 0;

    const iAmCustomer = t.customer_id === currentAccount.id;
    const other = iAmCustomer ? (t.worker && t.worker.name) : (t.customer && t.customer.name);
    $("chat-avatar").textContent = initials(other);
    $("modal-title").textContent = other || "Chat";
    $("modal-sub").textContent = t.listing_title || "Job chat";
    $("chat-messages").innerHTML = "";
    $("modal-backdrop").hidden = false;

    if (iAmCustomer) {
      const rv = await sb.from("reviews").select("id").eq("thread_id", t.id).maybeSingle();
      chat.reviewed = !!(rv && rv.data);
    }
    // remember which pilot surveys this person already answered for this chat
    const sv = await sb.from("surveys").select("kind").eq("thread_id", t.id).eq("user_id", currentAccount.id);
    (sv.data || []).forEach(x => surveyDone.add(t.id + ":" + x.kind));

    renderJobBar();

    const { data: msgs, error: mErr } = await sb.from("messages").select("*").eq("thread_id", t.id).order("created_at", { ascending: true });
    if (mErr) console.error(mErr);
    (msgs || []).forEach(addMessage);
    scrollChat();

    chat.channel = sb.channel("thread-" + t.id)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: "thread_id=eq." + t.id },
        payload => { addMessage(payload.new); scrollChat(); })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "threads", filter: "id=eq." + t.id },
        payload => { if (chat.thread) { chat.thread.job_status = payload.new.job_status; renderJobBar(); } })
      .subscribe();

    $("c-message").focus();
  }

  function closeChatChannel() {
    if (chat.channel) { sb.removeChannel(chat.channel); chat.channel = null; }
  }

  function closeChatModal() {
    const t = chat.thread, sent = chat.sent;
    $("modal-backdrop").hidden = true;
    $("contact-form").reset();
    closeChatChannel();
    chat.thread = null;
    chat.sent = 0;
    if (!$("view-requests").hidden) renderRequests();
    if (t && currentAccount) maybeAskSurvey(t, sent);
  }
  $("modal-close").addEventListener("click", closeChatModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "modal-backdrop") closeChatModal();
  });

  function scrollChat() {
    const c = $("chat-messages");
    c.scrollTop = c.scrollHeight;
  }

  function addMessage(m) {
    if (!m || chat.rendered.has(m.id)) return;
    chat.rendered.add(m.id);
    const container = $("chat-messages");

    if (m.kind === "system") {
      const s = document.createElement("div");
      s.className = "chat-system";
      s.textContent = m.body;
      container.appendChild(s);
      return;
    }
    const isMe = m.sender_id === currentAccount.id;
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble " + (isMe ? "from-me" : "from-other");
    bubble.textContent = m.body;
    container.appendChild(bubble);

    const time = document.createElement("div");
    time.className = "chat-time" + (isMe ? "" : " from-other-time");
    time.textContent = formatTime(m.created_at);
    container.appendChild(time);
  }

  async function sendMessage(text, kind) {
    if (!chat.thread) return false;
    const { data, error } = await sb.from("messages")
      .insert({ thread_id: chat.thread.id, sender_id: currentAccount.id, body: text, kind: kind || "text" })
      .select().single();
    if (error) { alert("Message not sent: " + errText(error)); return false; }
    addMessage(data);
    scrollChat();
    if (!kind) { chat.sent++; track("message_sent", { thread_id: chat.thread.id }); }
    return true;
  }

  $("contact-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("c-message");
    const text = input.value.trim();
    if (!text || !chat.thread) return;
    input.value = "";
    const ok = await sendMessage(text);
    if (!ok) input.value = text;
  });

  // ----- Job status bar (chatting -> agreed -> completed) + report + review -----
  const STATUS_LABEL = { chatting: "Chatting", agreed: "Job agreed", completed: "Completed", cancelled: "Cancelled" };
  const STATUS_NOTE = {
    agreed: "Job marked as agreed.",
    completed: "Job marked as completed.",
    cancelled: "Job was cancelled."
  };

  function renderJobBar() {
    const t = chat.thread, bar = $("job-bar"), box = $("review-box");
    if (!t) { bar.hidden = true; box.hidden = true; return; }
    const iAmCustomer = t.customer_id === currentAccount.id;

    let html = '<span class="job-status job-' + t.job_status + '">' + STATUS_LABEL[t.job_status] + "</span>";
    if (t.job_status === "chatting") html += '<button type="button" class="job-btn" data-set="agreed">Mark job agreed</button>';
    if (t.job_status === "agreed") html += '<button type="button" class="job-btn" data-set="completed">Mark completed</button>';
    if (t.job_status === "chatting" || t.job_status === "agreed") html += '<button type="button" class="job-btn ghost" data-set="cancelled">Cancel job</button>';
    html += '<button type="button" class="job-btn ghost" data-report="1">Report</button>';
    bar.innerHTML = html;
    bar.hidden = false;

    bar.querySelectorAll("[data-set]").forEach(b => b.addEventListener("click", () => setJobStatus(b.getAttribute("data-set"))));
    const rep = bar.querySelector("[data-report]");
    if (rep) rep.addEventListener("click", reportThread);

    box.hidden = !(t.job_status === "completed" && iAmCustomer && !chat.reviewed);
  }

  async function setJobStatus(status) {
    const t = chat.thread;
    if (!t) return;
    if (status === "cancelled" && !confirm("Cancel this job?")) return;
    const { error } = await sb.from("threads").update({ job_status: status }).eq("id", t.id);
    if (error) { alert("Couldn't update the job: " + errText(error)); return; }
    t.job_status = status;
    await sendMessage(STATUS_NOTE[status], "system");
    track("job_" + status, { thread_id: t.id, listing_id: t.listing_id, source: t.source });
    renderJobBar();
  }

  async function reportThread() {
    const t = chat.thread;
    if (!t) return;
    const reason = prompt("What's the problem? (e.g. no-show, scam, harassment, wrong price)");
    if (!reason || !reason.trim()) return;
    const target = t.customer_id === currentAccount.id ? t.worker_id : t.customer_id;
    const { error } = await sb.from("reports").insert({
      reporter_id: currentAccount.id, target_id: target, thread_id: t.id, reason: reason.trim()
    });
    if (error) { alert("Couldn't send the report: " + errText(error)); return; }
    track("report_submitted", { thread_id: t.id });
    alert("Thanks. Your report was sent to the Handle.ph team.");
  }

  $("review-box").addEventListener("submit", async (e) => {
    e.preventDefault();
    const t = chat.thread;
    if (!t) return;
    const rating = parseInt($("rv-rating").value, 10);
    const { error } = await sb.from("reviews").insert({
      thread_id: t.id, rating: rating, comment: $("rv-comment").value.trim() || null
    });
    if (error) { alert("Couldn't save your review: " + errText(error)); return; }
    chat.reviewed = true;
    $("rv-comment").value = "";
    track("review_submitted", { thread_id: t.id, rating: rating });
    renderJobBar();
  });

  // ---------- MY CHATS (customer and worker) ----------
  async function renderRequests() {
    const list = $("requests-list"), empty = $("requests-empty");
    const role = currentRole();
    $("requests-sub").textContent = role === "worker"
      ? "Customers who have messaged you about your listings."
      : "Conversations you've started with workers.";

    const { data, error } = await sb.from("threads")
      .select("id, listing_title, job_status, customer_id, worker_id, created_at, customer:profiles!threads_customer_id_fkey(name), worker:profiles!threads_worker_id_fkey(name), messages(body, created_at, sender_id, kind)")
      .order("created_at", { ascending: false });
    if (error) { console.error(error); return; }

    const threads = (data || []).map(t => {
      const msgs = (t.messages || []).slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      return Object.assign({}, t, { last: msgs[msgs.length - 1] || null });
    }).sort((a, b) => new Date(b.last ? b.last.created_at : b.created_at) - new Date(a.last ? a.last.created_at : a.created_at));

    list.innerHTML = "";
    empty.textContent = role === "worker"
      ? "No customer has messaged you yet. Make sure you've added at least one skill so people can find you."
      : "You haven't messaged anyone yet. Browse skills and open a chat to see it here.";
    empty.hidden = threads.length !== 0;

    threads.forEach(t => {
      const iAmCustomer = t.customer_id === currentAccount.id;
      const other = iAmCustomer ? (t.worker && t.worker.name) : (t.customer && t.customer.name);
      const last = t.last;
      const item = document.createElement("button");
      item.type = "button";
      item.className = "chat-list-item";
      item.innerHTML = `
        <div class="chat-list-avatar">${escapeHtml(initials(other))}</div>
        <div class="chat-list-info">
          <h4>${escapeHtml(other || "User")} — ${escapeHtml(t.listing_title || "Job")}<span class="req-status">${escapeHtml(STATUS_LABEL[t.job_status])}</span></h4>
          <p>${last ? (last.sender_id === currentAccount.id && last.kind !== "system" ? "You: " : "") + escapeHtml(last.body) : "No messages yet"}</p>
        </div>
        <div class="chat-list-time">${last ? formatTime(last.created_at) : ""}</div>
      `;
      item.addEventListener("click", () => openThread(t.id));
      list.appendChild(item);
    });
  }

  // Light polling so a worker sees new customers without reloading (only while My chats is open)
  setInterval(() => {
    if (currentAccount && !$("view-requests").hidden && $("modal-backdrop").hidden) renderRequests();
  }, 15000);

  // ---------- WORKER PROFILE ----------
  async function renderWorkerProfileBase() {
    if (!myProfile) return;
    const p = myProfile;
    $("profile-avatar").textContent = initials(p.name);
    $("profile-name").textContent = p.name || "Your name";
    $("profile-tagline").textContent = p.tagline || "";
    $("profile-location").textContent = "📍 " + (p.location || "Add your location");
    $("profile-bio").textContent = p.bio || "";

    await loadListings();
    const skillsWrap = $("profile-skills");
    const mine = listings.filter(l => l.ownerId === currentAccount.id);
    const distinct = [...new Set(mine.map(l => l.category))];
    skillsWrap.innerHTML = "";
    if (!distinct.length) {
      skillsWrap.innerHTML = '<p class="empty-state" style="margin:0;">Add a skill to show it here.</p>';
    } else {
      distinct.forEach(cat => {
        const chip = document.createElement("span");
        chip.className = "profile-skill-chip";
        chip.textContent = cat;
        skillsWrap.appendChild(chip);
      });
    }

    const [pf, rv] = await Promise.all([
      sb.from("portfolio_items").select("*").eq("owner_id", currentAccount.id).order("created_at", { ascending: false }),
      sb.from("reviews").select("*").eq("worker_id", currentAccount.id).order("created_at", { ascending: false })
    ]);

    const grid = $("portfolio-grid");
    grid.innerHTML = "";
    const items = pf.data || [];
    $("portfolio-empty").hidden = items.length !== 0;
    items.forEach(it => {
      const card = document.createElement("div");
      card.className = "portfolio-card";
      card.innerHTML = `
        <div class="portfolio-emoji">${escapeHtml(it.emoji)}</div>
        <h4>${escapeHtml(it.title)}</h4>
        <p>${escapeHtml(it.descr)}</p>
      `;
      grid.appendChild(card);
    });

    const reviewsList = $("reviews-list");
    reviewsList.innerHTML = "";
    const reviews = rv.data || [];
    if (!reviews.length) {
      reviewsList.innerHTML = '<p class="empty-state" style="margin:0;">No reviews yet. Reviews appear after customers complete a job with you.</p>';
    }
    reviews.forEach(r => {
      const item = document.createElement("div");
      item.className = "review-item";
      item.innerHTML = `
        <div class="review-stars">${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}</div>
        <h4>Verified customer</h4>
        <p>${escapeHtml(r.comment || "")}</p>
      `;
      reviewsList.appendChild(item);
    });
  }

  // ---------- WORKER PROFILE: wrapper adds "My listings" + onboarding checklist ----------
  async function renderWorkerProfile() {
    await renderWorkerProfileBase();
    if (!currentAccount) return;
    const rows = await loadMyListings();
    renderMyListings(rows);
    await renderChecklist(rows);
  }

  // ---------- EDIT PROFILE MODAL (name, tagline, location, bio, private phone) ----------
  async function openEditProfile() {
    $("ep-name").value = myProfile.name || "";
    $("ep-tagline").value = myProfile.tagline === DEFAULT_TAGLINE ? "" : (myProfile.tagline || "");
    $("ep-location").value = myProfile.location || "";
    $("ep-bio").value = myProfile.bio === DEFAULT_BIO ? "" : (myProfile.bio || "");
    $("ep-phone").value = "";
    $("edit-profile-backdrop").hidden = false;
    const { data } = await sb.from("profile_private").select("phone").eq("id", currentAccount.id).maybeSingle();
    if (data && data.phone && !$("ep-phone").value) $("ep-phone").value = data.phone;
  }
  $("edit-profile-btn").addEventListener("click", openEditProfile);
  $("edit-profile-close").addEventListener("click", () => { $("edit-profile-backdrop").hidden = true; });
  $("edit-profile-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "edit-profile-backdrop") $("edit-profile-backdrop").hidden = true;
  });
  $("edit-profile-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const phoneRaw = $("ep-phone").value.trim();
    const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
    if (phoneRaw && !phone) { alert("Please enter a valid Philippine mobile number, like 0917 123 4567."); return; }

    const patch = {
      name: $("ep-name").value.trim(),
      tagline: $("ep-tagline").value.trim(),
      location: $("ep-location").value.trim(),
      bio: $("ep-bio").value.trim()
    };
    const { data, error } = await sb.from("profiles").update(patch).eq("id", currentAccount.id).select().single();
    if (error) { alert("Couldn't save your profile: " + errText(error)); return; }
    if (phone) {
      const r = await sb.from("profile_private").upsert({ id: currentAccount.id, phone: phone, updated_at: new Date().toISOString() });
      if (r.error) alert("Your profile was saved, but the number wasn't: " + errText(r.error));
    }
    myProfile = data;
    $("edit-profile-backdrop").hidden = true;
    updateAccountBadge();
    track("profile_updated", { has_phone: !!phone });
    renderWorkerProfile();
  });

  // ---------- MY LISTINGS (edit / pause / delete) ----------
  let editingListingId = null;

  function parseRate(rate) {
    const unit = rate.match(/\/\s*([A-Za-z]+)/);
    return { rate_value: aiNum(rate), rate_unit: unit ? unit[1].toLowerCase() : null };
  }
  function normalizeCategory(c) {
    const known = allKnownCategories().find(k => k.toLowerCase() === c.toLowerCase());
    return known || c;
  }
  async function loadMyListings() {
    const { data, error } = await sb.from("listings").select("*")
      .eq("owner_id", currentAccount.id).order("created_at", { ascending: false });
    if (error) { console.error(error); return []; }
    return data || [];
  }
  async function refreshWorkerListings() {
    const rows = await loadMyListings();
    renderMyListings(rows);
    await loadListings();
    populateCategoryDatalist();
    await renderChecklist(rows);
  }

  function renderMyListings(rows) {
    const box = $("my-listings");
    box.innerHTML = "";
    $("my-listings-empty").hidden = rows.length !== 0;
    rows.forEach(r => {
      const card = document.createElement("div");
      card.className = "my-listing" + (r.is_active ? "" : " is-paused");
      card.innerHTML = `
        <div class="my-listing-top">
          <div>
            <h4>${escapeHtml(r.title)}</h4>
            <p>${escapeHtml(r.category)} · ${escapeHtml(r.location || "")} · ${escapeHtml(r.rate_text || "")}</p>
          </div>
          <span class="listing-state ${r.is_active ? "is-live" : "is-off"}">${r.is_active ? "Live" : "Paused"}</span>
        </div>
        <div class="my-listing-actions">
          <button type="button" class="job-btn" data-act="edit">Edit</button>
          <button type="button" class="job-btn ghost" data-act="toggle">${r.is_active ? "Pause" : "Resume"}</button>
          <button type="button" class="job-btn ghost danger" data-act="delete">Delete</button>
        </div>`;
      card.querySelector('[data-act="edit"]').onclick = () => openEditListing(r);
      card.querySelector('[data-act="toggle"]').onclick = () => toggleListing(r);
      card.querySelector('[data-act="delete"]').onclick = () => deleteListing(r);
      box.appendChild(card);
    });
  }

  function openEditListing(r) {
    editingListingId = r.id;
    $("el-category").value = r.category || "";
    $("el-location").value = r.location || "";
    $("el-title").value = r.title || "";
    $("el-desc").value = r.descr || "";
    $("el-rate").value = r.rate_text || "";
    populateCategoryDatalist();
    $("edit-listing-backdrop").hidden = false;
  }
  $("edit-listing-close").addEventListener("click", () => { $("edit-listing-backdrop").hidden = true; });
  $("edit-listing-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "edit-listing-backdrop") $("edit-listing-backdrop").hidden = true;
  });
  $("edit-listing-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!editingListingId) return;
    const rate = $("el-rate").value.trim();
    const patch = Object.assign({
      category: normalizeCategory($("el-category").value.trim()),
      title: $("el-title").value.trim(),
      descr: $("el-desc").value.trim(),
      location: $("el-location").value.trim(),
      rate_text: rate
    }, parseRate(rate));
    const { error } = await sb.from("listings").update(patch).eq("id", editingListingId).eq("owner_id", currentAccount.id);
    if (error) { alert("Couldn't save your changes: " + errText(error)); return; }
    track("listing_updated", { category: patch.category, location: patch.location, rate_value: patch.rate_value });
    $("edit-listing-backdrop").hidden = true;
    editingListingId = null;
    toast("Skill updated");
    refreshWorkerListings();
  });

  async function toggleListing(r) {
    const next = !r.is_active;
    const { error } = await sb.from("listings").update({ is_active: next }).eq("id", r.id).eq("owner_id", currentAccount.id);
    if (error) { alert("Couldn't update that listing: " + errText(error)); return; }
    track(next ? "listing_resumed" : "listing_paused", { category: r.category });
    toast(next ? "Listing is live again" : "Listing paused. Customers can't see it.");
    refreshWorkerListings();
  }

  async function deleteListing(r) {
    if (!confirm('Delete "' + r.title + '"? This can\'t be undone. Existing chats are kept.')) return;
    const { error } = await sb.from("listings").delete().eq("id", r.id).eq("owner_id", currentAccount.id);
    if (error) { alert("Couldn't delete that listing: " + errText(error)); return; }
    track("listing_deleted", { category: r.category });
    toast("Listing deleted");
    refreshWorkerListings();
  }

  async function prefillPhone() {
    if (!currentAccount) return;
    const { data } = await sb.from("profile_private").select("phone").eq("id", currentAccount.id).maybeSingle();
    if (data && data.phone && !$("f-contact").value) $("f-contact").value = data.phone;
  }

  // ---------- WORKER ONBOARDING CHECKLIST ----------
  async function renderChecklist(rows) {
    const card = $("onboarding-card");
    if (!card || !currentAccount || !myProfile) return;
    const uid = currentAccount.id;
    const [ph, pf] = await Promise.all([
      sb.from("profile_private").select("phone").eq("id", uid).maybeSingle(),
      sb.from("portfolio_items").select("id", { count: "exact", head: true }).eq("owner_id", uid)
    ]);
    const p = myProfile;
    const items = [
      { done: !!(p.tagline && p.tagline !== DEFAULT_TAGLINE && p.bio && p.bio !== DEFAULT_BIO && p.location),
        text: "Complete your profile", hint: "Tagline, about you, and your area", btn: "Edit profile",
        act: () => $("edit-profile-btn").click() },
      { done: rows.length > 0,
        text: "Post your first skill", hint: "So customers can find you", btn: "Add a skill",
        act: () => showView("post") },
      { done: !!(ph.data && ph.data.phone),
        text: "Add your mobile number", hint: "Private. Only the Handle.ph team can see it", btn: "Add number",
        act: () => $("edit-profile-btn").click() },
      { done: (pf.count || 0) > 0,
        text: "Add a work sample", hint: "Show customers what you can do", btn: "Add sample",
        act: () => $("add-portfolio-btn").click() }
    ];
    const doneCount = items.filter(i => i.done).length;

    if (doneCount === items.length) {
      card.hidden = true;
      if (!p.onboarded_at) {
        const { data } = await sb.from("profiles").update({ onboarded_at: new Date().toISOString() }).eq("id", uid).select().single();
        if (data) { myProfile = data; track("onboarding_completed", {}); toast("Profile complete. You're ready for customers!"); }
      }
      return;
    }

    card.hidden = false;
    card.innerHTML =
      '<h3>Get set up</h3><p class="checklist-sub">' + doneCount + " of " + items.length + " done. Complete profiles get found more.</p>" +
      '<div class="checklist-bar"><span style="width:' + Math.round(doneCount / items.length * 100) + '%"></span></div>';
    items.forEach(it => {
      const row = document.createElement("div");
      row.className = "check-item" + (it.done ? " is-done" : "");
      row.innerHTML = '<span class="check-dot">' + (it.done ? "✓" : "") + "</span>" +
        '<div class="check-text"><strong>' + escapeHtml(it.text) + "</strong><small>" + escapeHtml(it.hint) + "</small></div>";
      if (!it.done) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "check-btn"; b.textContent = it.btn;
        b.onclick = it.act;
        row.appendChild(b);
      }
      card.appendChild(row);
    });
  }

  // ---------- ADD PORTFOLIO MODAL ----------
  let selectedEmoji = EMOJI_OPTIONS[0];
  function buildEmojiPicker() {
    const picker = $("emoji-picker");
    picker.innerHTML = "";
    EMOJI_OPTIONS.forEach(emoji => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "emoji-option" + (emoji === selectedEmoji ? " is-selected" : "");
      btn.textContent = emoji;
      btn.addEventListener("click", () => {
        selectedEmoji = emoji;
        picker.querySelectorAll(".emoji-option").forEach(b => b.classList.remove("is-selected"));
        btn.classList.add("is-selected");
      });
      picker.appendChild(btn);
    });
  }
  $("add-portfolio-btn").addEventListener("click", () => {
    selectedEmoji = EMOJI_OPTIONS[0];
    buildEmojiPicker();
    $("portfolio-form").reset();
    $("portfolio-backdrop").hidden = false;
  });
  $("portfolio-close").addEventListener("click", () => { $("portfolio-backdrop").hidden = true; });
  $("portfolio-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "portfolio-backdrop") $("portfolio-backdrop").hidden = true;
  });
  $("portfolio-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await sb.from("portfolio_items").insert({
      owner_id: currentAccount.id,
      emoji: selectedEmoji,
      title: $("pf-title").value.trim(),
      descr: $("pf-desc").value.trim()
    });
    if (error) { alert("Couldn't add that work sample: " + errText(error)); return; }
    track("portfolio_added", {});
    $("portfolio-backdrop").hidden = true;
    renderWorkerProfile();
  });

  // ---------- AI ASSISTANT (rule-based; logs intake text for pilot research) ----------
  const AI_RULES = {
    "Plumbing": ["gripo","tumutulo","tubo","tulo","barado","baradong","inidoro","lababo","plumb","tubero","leak","faucet","water heater"],
    "Electrical": ["kuryente","ilaw","outlet","saksakan","breaker","short","electric","kable","wire","spark","wiring"],
    "Cleaning": ["linis","aircon","cleaning","kusot","deep clean"],
    "Tutoring": ["tutor","math","turuan","aral","assignment","reviewer","homework"],
    "Tech Support": ["laptop","computer","wifi","virus","cellphone","printer"],
    "Carpentry": ["kahoy","cabinet","pinto","mesa","furniture","shelf","carpent"],
    "Beauty & Wellness": ["makeup","gupit","hair","bridal","masahe","massage"],
    "Events Staffing": ["event","birthday","handaan","party","host"],
    "Automotive": ["kotse","sasakyan","motor","gulong","preno","mekaniko"],
    "Gardening": ["hardin","halaman","garden","damo"],
    "Video Editing": ["video","vlog","reel"],
    "Graphic Design": ["logo","poster","graphic","tarpaulin"],
    "Photo Editing": ["litrato","photo","retouch"]
  };
  const AI_Q = {
    "Plumbing": "Is the water still leaking right now?",
    "Electrical": "Any burning smell, sparks, or a tripped breaker?",
    "Cleaning": "How many rooms or units need cleaning?",
    "Tutoring": "What grade level or subject?",
    "Tech Support": "What device is it, and what is the problem?"
  };
  const AI_URG = { urgent: "Urgent: today or tonight", soon: "Soon: within a few days", flexible: "Flexible" };
  const ai = { text: "", cat: "", urg: "", area: "", answer: "", q: "", est: null };

  function aiUrgency(t) {
    t = t.toLowerCase();
    if (/ngayong gabi|ngayon|tonight|urgent|asap|emergency|agad|right now|today|ngayong araw/.test(t)) return "urgent";
    if (/bukas|tomorrow|this week|mamaya|sa linggo/.test(t)) return "soon";
    return "flexible";
  }
  function aiStep(n, note) {
    const li = document.querySelector('#ai-steps li[data-step="' + n + '"]');
    li.classList.add("is-done");
    li.querySelector(".ai-step-note").textContent = note || "";
  }
  function aiReset() {
    document.querySelectorAll("#ai-steps li").forEach(li => {
      li.classList.remove("is-done");
      li.querySelector(".ai-step-note").textContent = "";
    });
    $("ai-results").innerHTML = "";
  }
  function aiOpts(list, sel) {
    return list.map(v => "<option" + (v === sel ? " selected" : "") + ">" + escapeHtml(v) + "</option>").join("");
  }

  async function aiAnalyze() {
    const text = $("ai-input").value.trim();
    if (text.length < 4) { $("ai-input").focus(); return; }
    aiReset();
    await loadListings();
    ai.text = text;
    const low = " " + text.toLowerCase() + " ";
    let best = "", hits = 0;
    Object.keys(AI_RULES).forEach(c => {
      const h = AI_RULES[c].filter(k => low.includes(k)).length;
      if (h > hits) { hits = h; best = c; }
    });
    ai.urg = aiUrgency(text);
    const locs = [...new Set(listings.map(l => l.location).filter(Boolean))].sort();
    const area = locs.find(l => low.includes(l.toLowerCase())) || "";
    const cats = allKnownCategories();
    if (best && !cats.includes(best)) cats.push(best);
    ai.q = AI_Q[best] || "Anything specific the worker should know?";
    aiStep(1, (best || "Service not clear yet") + " · " + AI_URG[ai.urg]);
    track("ai_intake", { text: text.slice(0, 500), category: best || null, urgency: ai.urg, area_detected: area || null });

    $("ai-results").innerHTML =
      '<div class="ai-card ai-pop"><p class="ai-label orange">CONFIRM DETAILS</p><div class="ai-form">' +
      '<label>Service<select id="ai-cat"><option value="">Choose a service</option>' + aiOpts(cats, best) + "</select></label>" +
      '<label>Urgency<select id="ai-urg">' + Object.keys(AI_URG).map(k => '<option value="' + k + '"' + (k === ai.urg ? " selected" : "") + ">" + AI_URG[k] + "</option>").join("") + "</select></label>" +
      '<label>Your area<select id="ai-area"><option value="">Choose your area</option>' + aiOpts(locs, area) + "</select></label>" +
      '<label class="wide">' + escapeHtml(ai.q) + '<input id="ai-ans" placeholder="Short answer (optional)"></label></div>' +
      '<button class="ai-btn" id="ai-go" type="button">Get estimate and matches</button></div><div id="ai-out"></div>';
    $("ai-go").onclick = aiMatch;
    $("ai-results").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function aiMatch() {
    ai.cat = $("ai-cat").value; ai.urg = $("ai-urg").value;
    ai.area = $("ai-area").value; ai.answer = $("ai-ans").value.trim();
    if (!ai.cat) { $("ai-cat").focus(); return; }
    if (!ai.area) { $("ai-area").focus(); return; }
    aiStep(2, "Confirmed: " + ai.cat + " in " + ai.area);

    const all = listings.filter(l => l.category.toLowerCase() === ai.cat.toLowerCase());
    const near = all.filter(l => l.location === ai.area);
    const pool = near.length ? near : all;
    const nums = pool.map(l => aiNum(l.rate)).filter(n => n !== null);
    const units = [...new Set(pool.map(l => (l.rate.match(/\/\s*(\w+)/) || [])[1]).filter(Boolean))];
    ai.est = null;
    if (nums.length) {
      const lo = Math.min(...nums), hi = Math.max(...nums);
      ai.est = "₱" + lo.toLocaleString() + (hi > lo ? " – ₱" + hi.toLocaleString() : "") + (units.length === 1 ? " / " + units[0] : " (units vary)");
    }
    aiStep(3, ai.est ? ai.est + " (estimate)" : "Not enough listings to estimate yet");

    const top = all.map(l => {
      const rm = ratingMap[l.ownerId];
      const avg = rm ? rm.sum / rm.n : null;
      const same = l.location === ai.area;
      const hasPf = portfolioOwners.has(l.ownerId);
      const score = 50 + (same ? 20 : 0) + (hasPf ? 5 : 0) + (avg ? (avg - 3) * 8 : 0);
      const why = ["Skill match", same ? "Same area" : "Different area"];
      if (hasPf) why.push("Has portfolio");
      why.push(rm ? "★ " + avg.toFixed(1) + " (" + rm.n + ")" : "New on Handle.ph");
      return { l: l, score: score, why: why };
    }).sort((a, b) => b.score - a.score).slice(0, 3);
    aiStep(4, top.length ? top.length + " suggested, you choose" : "No listed workers for this service yet");

    track("ai_match_confirmed", { category: ai.cat, urgency: ai.urg, area: ai.area, estimate: ai.est, matches: top.length });
    if (!top.length) track("unmatched_demand", { category: ai.cat, area: ai.area, text: ai.text.slice(0, 500) });

    $("ai-out").innerHTML =
      '<div class="ai-card ai-pop"><p class="ai-label orange">PRICE ESTIMATE</p><p class="ai-big">' + escapeHtml(ai.est || "Not enough data") + "</p>" +
      '<p class="ai-muted">Based on ' + pool.length + " listed rate" + (pool.length === 1 ? "" : "s") + (near.length ? " in " + escapeHtml(ai.area) : " across all areas") +
      ". An estimate, not a quotation. It will use completed-job data once the platform has it.</p></div>" +
      '<p class="ai-label cyan ai-gap">SUGGESTED WORKERS. YOU CHOOSE.</p><div class="ai-matches">' +
      (top.map(t => '<div class="ai-match" data-id="' + escapeHtml(t.l.id) + '"><h4>' + escapeHtml(t.l.name) + '</h4><p class="ai-muted">' + escapeHtml(t.l.title) + " · " + escapeHtml(t.l.location) + " · " + escapeHtml(t.l.rate) + '</p><div class="ai-chips">' +
        t.why.map(w => "<span>" + escapeHtml(w) + "</span>").join("") + '</div><button class="ai-btn ghost" type="button" data-pick="' + escapeHtml(t.l.id) + '">Choose</button></div>').join("") ||
        '<p class="ai-muted">No workers are listed for this service yet. We have noted this request. Try Browse skills, or pick a different service above.</p>') +
      '</div><div id="ai-draft"></div>';
    $("ai-out").querySelectorAll("[data-pick]").forEach(b => { b.onclick = () => aiDraft(b.getAttribute("data-pick")); });
  }

  function aiDraft(id) {
    const l = listings.find(x => x.id === id);
    if (!l) return;
    document.querySelectorAll(".ai-match").forEach(c => c.classList.toggle("is-picked", c.getAttribute("data-id") === id));
    aiStep(5, "Draft ready for " + l.name + ", waiting for your approval");
    $("ai-draft").innerHTML =
      '<div class="ai-card ai-pop"><p class="ai-label orange">JOB REQUEST: REVIEW BEFORE SENDING</p>' +
      '<label class="ai-lbl">What the worker will see<textarea id="ai-msg" rows="4"></textarea></label>' +
      '<div class="ai-actions"><button class="ai-btn" id="ai-send" type="button">Approve and send to ' + escapeHtml(l.name) + '</button>' +
      '<button class="ai-btn ghost" id="ai-restart" type="button">Start over</button></div></div>';
    $("ai-msg").value = "Job request: " + ai.cat + ", " + AI_URG[ai.urg].toLowerCase() + ", in " + ai.area + '. "' + ai.text + '"' +
      (ai.answer ? " " + ai.q + " " + ai.answer + "." : "") + (ai.est ? " Estimated range: " + ai.est + " (estimate only)." : "");
    $("ai-send").onclick = async () => {
      const msg = $("ai-msg").value.trim();
      if (!msg) return;
      await openChat(id, "ai_match");
      if (!chat.thread) return;
      const ok = await sendMessage(msg);
      if (ok) {
        track("ai_request_sent", { listing_id: id, category: ai.cat });
        aiStep(5, "Sent to " + l.name + ". Continue in My chats.");
      }
    };
    $("ai-restart").onclick = () => { aiReset(); $("ai-input").value = ""; $("ai-input").focus(); };
    $("ai-draft").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function initAssistant() {
    const examples = [
      "Tumutulo ang gripo sa kusina. Kailangan ko ngayong gabi.",
      "Need a video editor for a birthday reel, due tomorrow.",
      "Nasira ang aircon namin sa Quezon City, pa-linis po."
    ];
    examples.forEach(t => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ai-chip";
      b.textContent = t.length > 34 ? t.slice(0, 32) + "…" : t;
      b.title = t;
      b.onclick = () => { $("ai-input").value = t; };
      $("ai-examples").appendChild(b);
    });
    $("ai-analyze").onclick = aiAnalyze;
  }

  // ---------- TOAST ----------
  function toast(msg) {
    document.querySelectorAll(".toast").forEach(x => x.remove());
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.classList.add("is-out"), 2600);
    setTimeout(() => t.remove(), 3100);
  }

  // ---------- FEEDBACK BUTTON ----------
  $("feedback-fab").addEventListener("click", () => {
    $("feedback-form").reset();
    $("feedback-backdrop").hidden = false;
    track("feedback_opened", { view: currentView });
  });
  $("feedback-top").addEventListener("click", () => $("feedback-fab").click());
  $("feedback-close").addEventListener("click", () => { $("feedback-backdrop").hidden = true; });
  $("feedback-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "feedback-backdrop") $("feedback-backdrop").hidden = true;
  });
  $("feedback-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentAccount) return;
    const message = $("fb-message").value.trim();
    if (!message) return;
    const kind = $("fb-kind").value;
    const { error } = await sb.from("feedback").insert({
      user_id: currentAccount.id,
      kind: kind,
      message: message,
      rating: parseInt($("fb-rating").value, 10) || null,
      page: currentView,
      device: window.innerWidth <= 760 ? "phone" : "desktop"
    });
    if (error) { alert("Couldn't send your feedback: " + errText(error)); return; }
    track("feedback_sent", { kind: kind, view: currentView });
    $("feedback-backdrop").hidden = true;
    toast("Thanks! Your feedback was sent.");
  });

  // ---------- PILOT SURVEYS (after a chat, after a job) ----------
  const surveyDone = new Set();      // "threadId:kind" already answered
  const surveySkipped = new Set();   // skipped this session, don't nag again
  let surveyCtx = null, surveyAnswer = null;

  const SURVEY_TEXT = {
    after_chat: {
      q: "Did you find what you needed?",
      opts: [["yes", "Yes"], ["partly", "Not yet"], ["no", "No"]],
      ph: "What was missing? (optional)"
    },
    after_job_customer: {
      q: "Would you use Handle.ph again for your next job?",
      opts: [["yes", "Yes"], ["maybe", "Maybe"], ["no", "No"]],
      ph: "Anything we should improve? (optional)"
    },
    after_job_worker: {
      q: "Would you use Handle.ph again to find customers?",
      opts: [["yes", "Yes"], ["maybe", "Maybe"], ["no", "No"]],
      ph: "Anything we should improve? (optional)"
    }
  };

  function maybeAskSurvey(t, sent) {
    if (!currentAccount) return;
    const role = t.customer_id === currentAccount.id ? "customer" : "worker";
    let kind = null;
    if (t.job_status === "completed") kind = "after_job";
    else if (role === "customer" && sent > 0) kind = "after_chat";
    if (!kind) return;
    const key = t.id + ":" + kind;
    if (surveyDone.has(key) || surveySkipped.has(key)) return;
    openSurvey({ kind: kind, threadId: t.id, key: key, role: role });
  }

  function openSurvey(ctx) {
    const cfg = ctx.kind === "after_chat" ? SURVEY_TEXT.after_chat
      : (ctx.role === "customer" ? SURVEY_TEXT.after_job_customer : SURVEY_TEXT.after_job_worker);
    surveyCtx = ctx;
    surveyAnswer = null;
    $("sv-q").textContent = cfg.q;
    $("sv-comment").value = "";
    $("sv-comment").placeholder = cfg.ph;
    $("sv-send").disabled = true;
    const box = $("sv-options");
    box.innerHTML = "";
    cfg.opts.forEach(o => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "sv-opt"; b.textContent = o[1];
      b.onclick = () => {
        surveyAnswer = o[0];
        box.querySelectorAll(".sv-opt").forEach(x => x.classList.remove("is-selected"));
        b.classList.add("is-selected");
        $("sv-send").disabled = false;
      };
      box.appendChild(b);
    });
    $("survey-backdrop").hidden = false;
  }

  function skipSurvey() {
    if (surveyCtx) {
      surveySkipped.add(surveyCtx.key);
      track("survey_skipped", { kind: surveyCtx.kind });
    }
    surveyCtx = null;
    $("survey-backdrop").hidden = true;
  }
  $("sv-skip").addEventListener("click", skipSurvey);
  $("survey-close").addEventListener("click", skipSurvey);
  $("survey-backdrop").addEventListener("click", (e) => { if (e.target.id === "survey-backdrop") skipSurvey(); });

  $("sv-send").addEventListener("click", async () => {
    if (!surveyCtx || !surveyAnswer) return;
    const ctx = surveyCtx;
    const { error } = await sb.from("surveys").insert({
      user_id: currentAccount.id,
      thread_id: ctx.threadId,
      kind: ctx.kind,
      role: ctx.role,
      answer: surveyAnswer,
      comment: $("sv-comment").value.trim() || null
    });
    if (error && error.code !== "23505") { alert("Couldn't save your answer: " + errText(error)); return; }
    surveyDone.add(ctx.key);
    track("survey_submitted", { kind: ctx.kind, role: ctx.role, answer: surveyAnswer });
    surveyCtx = null;
    $("survey-backdrop").hidden = true;
    toast("Thanks for the feedback!");
  });

  // ---------- INSTALLABLE APP (home screen icon) ----------
  let deferredInstall = null;
  function bannerDismissed() { try { return localStorage.getItem("handleph_install_dismissed") === "1"; } catch (e) { return false; } }
  function hideInstallUI() { $("install-banner").hidden = true; $("install-btn").hidden = true; }

  async function runInstall() {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    const choice = await deferredInstall.userChoice;
    track("install_prompt", { outcome: choice && choice.outcome });
    deferredInstall = null;
    hideInstallUI();
  }
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstall = e;
    $("install-btn").hidden = false;
    if (!bannerDismissed()) $("install-banner").hidden = false;
  });
  window.addEventListener("appinstalled", () => { track("app_installed", {}); deferredInstall = null; hideInstallUI(); });
  $("install-btn").addEventListener("click", runInstall);
  $("install-banner-btn").addEventListener("click", runInstall);
  $("install-banner-x").addEventListener("click", () => {
    try { localStorage.setItem("handleph_install_dismissed", "1"); } catch (e) { /* ignore */ }
    $("install-banner").hidden = true;
  });

  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isStandalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone;
  if (isIos && !isStandalone) $("ios-install-hint").hidden = false;

  if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener("load", () => { navigator.serviceWorker.register("sw.js").catch(() => {}); });
  }

  // ---------- MOBILE HELPERS ----------
  // 1) Lock page scroll while any modal/sheet is open.
  const modalObserver = new MutationObserver(() => {
    const open = [...document.querySelectorAll(".modal-backdrop")].some(m => !m.hidden);
    document.body.classList.toggle("modal-open", open);
  });
  document.querySelectorAll(".modal-backdrop").forEach(m =>
    modalObserver.observe(m, { attributes: true, attributeFilter: ["hidden"] }));

  // 2) Keep the full-screen chat sized to the visible area when the phone keyboard opens.
  if (window.visualViewport) {
    const syncViewport = () => {
      const vv = window.visualViewport;
      document.documentElement.style.setProperty("--vvh", vv.height + "px");
      document.documentElement.style.setProperty("--vvt", vv.offsetTop + "px");
      if (!$("modal-backdrop").hidden) scrollChat();
    };
    window.visualViewport.addEventListener("resize", syncViewport);
    window.visualViewport.addEventListener("scroll", syncViewport);
    syncViewport();
  }
  $("c-message").addEventListener("focus", () => setTimeout(scrollChat, 300));

  // ---------- INIT ----------
  initHome();
  initAssistant();
  applyRoleToBody();
  showView("login");

  if (initLoginUI()) {
    // Fires once on page load (INITIAL_SESSION) and again on sign-in / sign-out.
    // Deferred with setTimeout so we never call Supabase from inside its own callback.
    sb.auth.onAuthStateChange((event, session) => {
      setTimeout(() => { handleSession(session); }, 0);
    });
  }
})();
