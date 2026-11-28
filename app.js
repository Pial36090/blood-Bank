const groups = ["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"];
const $ = id => document.getElementById(id);
let donors = [];
let adminDonors = [];
let ownDonor = null;
let requests = [];
let adminRequests = [];
let statistics = { total_donors: 0, ready_donors: 0, resting_donors: 0, ready_by_blood_group: {} };
let user = null;
let client = null;
let searchGeneration = 0;
let modalMode = "register";
let modalOpener = null;
let toastTimer;

function unwrap(result) {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}
function appUser(authUser) {
  if (!authUser) return null;
  return {
    id: authUser.id,
    role: authUser.app_metadata?.role === "admin" ? "admin" : "donor",
    name: authUser.user_metadata?.full_name || authUser.email || "Donor",
    email: authUser.email || ""
  };
}
function donorRecord(row) {
  return {
    id: row.donor_id || row.id,
    name: row.full_name,
    blood: row.blood_group,
    city: row.location,
    phone: row.phone || "",
    contact: row.phone || "",
    lastDonation: row.last_donation_date || null,
    available: row.is_manual_available ?? row.availability_status !== "unavailable",
    role: row.role || "donor",
    verified: row.is_verified ?? true
  };
}
function requestRecord(row) {
  return {
    id: row.id,
    blood: row.blood_group,
    city: row.city_area,
    note: row.note,
    status: row.status,
    createdAt: row.created_at
  };
}
async function initializeSupabase() {
  const response = await fetch("/api/config", { cache: "no-store" });
  const config = await response.json();
  if (!response.ok) throw new Error(config.error || `Configuration request failed (${response.status}).`);
  if (!window.supabase?.createClient) throw new Error("Supabase client library did not load. Check your internet connection and reload.");
  client = window.supabase.createClient(config.url, config.publishableKey);
}
async function api(url, options = {}) {
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : {};
  if (url === "/api/me") {
    const result = unwrap(await client.auth.getSession());
    return { user: appUser(result.session?.user) };
  }
  const parsedUrl = new URL(url, location.origin);
  if (parsedUrl.pathname === "/api/donors" && method === "GET") {
    const rows = unwrap(await client.rpc("search_donors", {
      p_blood_group: parsedUrl.searchParams.get("blood") || null,
      p_location: parsedUrl.searchParams.get("city") || null
    }));
    return rows.map(donorRecord);
  }
  if (url === "/api/admin/donors" && method === "GET") {
    const rows = unwrap(await client.from("donors").select("*").order("created_at", { ascending: false }));
    return rows.map(donorRecord);
  }
  if (url === "/api/stats" && method === "GET") {
    const rows = unwrap(await client.rpc("donor_statistics"));
    return Array.isArray(rows) ? rows[0] : rows;
  }
  if (url === "/api/profile" && method === "GET") {
    if (!user) throw new Error("Donor sign-in required.");
    const row = unwrap(await client.from("donors").select("*").eq("id", user.id).single());
    const donor = donorRecord(row);
    donor.contact = donor.contact || user.email;
    return donor;
  }
  if (url === "/api/requests" && method === "GET") {
    const rows = unwrap(await client.from("blood_requests").select("*").eq("status", "open")
      .order("created_at", { ascending: false }).limit(10));
    return rows.map(requestRecord);
  }
  if (url === "/api/admin/requests" && method === "GET") {
    const rows = unwrap(await client.from("blood_requests").select("*").order("created_at", { ascending: false }));
    return rows.map(requestRecord);
  }
  if (url === "/api/register" && method === "POST") {
    const result = unwrap(await client.auth.signUp({
      email: body.email,
      password: body.password,
      options: {
        data: {
          full_name: body.name.trim(),
          phone: body.phone.trim(),
          blood_group: body.blood,
          location: body.city.trim(),
          last_donation_date: body.lastDonation,
          publicly_listed: body.publiclyListed
        }
      }
    }));
    return { user: appUser(result.user), session: result.session };
  }
  if ((url === "/api/login" || url === "/api/admin/login") && method === "POST") {
    const isAdminLogin = url === "/api/admin/login";
    const result = unwrap(await client.auth.signInWithPassword({
      email: body.identifier || body.email,
      password: body.password
    }));
    const signedInUser = appUser(result.user);
    if (isAdminLogin && signedInUser?.role !== "admin") {
      unwrap(await client.auth.signOut());
      user = null;
      ownDonor = null;
      adminDonors = [];
      syncAuthActions();
      throw new Error("This account does not have administrator access.");
    }
    return { user: signedInUser };
  }
  if (url === "/api/logout" && method === "POST") {
    unwrap(await client.auth.signOut());
    return { ok: true };
  }
  if (url === "/api/admin/donors" && method === "POST") {
    const session = unwrap(await client.auth.getSession()).session;
    if (!session?.access_token) throw new Error("Administrator sign-in is required.");
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`
      },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }
  if (url === "/api/profile" && method === "PATCH") {
    if (!user || user.role !== "donor") throw new Error("Donor sign-in required.");
    const row = unwrap(await client.from("donors").update({
      full_name: body.name.trim(),
      location: body.city.trim(),
      phone: body.phone.trim()
    }).eq("id", user.id).select("*").single());
    return { user: { ...user, name: row.full_name }, donor: donorRecord(row) };
  }
  if (url === "/api/profile/donation" && method === "POST") {
    if (!user || user.role !== "donor") throw new Error("Donor sign-in required.");
    unwrap(await client.from("donors").update({ last_donation_date: body.date }).eq("id", user.id));
    return { ok: true };
  }
  if (url === "/api/profile/availability" && method === "PATCH") {
    if (!user || user.role !== "donor") throw new Error("Donor sign-in required.");
    unwrap(await client.from("donors").update({ is_manual_available: body.available }).eq("id", user.id));
    return { ok: true };
  }
  if (url === "/api/admin/requests" && method === "POST") {
    const row = unwrap(await client.from("blood_requests").insert({
      blood_group: body.blood,
      city_area: body.city.trim(),
      note: body.note.trim(),
      created_by: user?.id
    }).select("*").single());
    return requestRecord(row);
  }
  const requestMatch = url.match(/^\/api\/admin\/requests\/([^/]+)$/);
  if (requestMatch && method === "PATCH") {
    const patch = {};
    if (body.blood !== undefined) patch.blood_group = body.blood;
    if (body.city !== undefined) patch.city_area = body.city.trim();
    if (body.note !== undefined) patch.note = body.note.trim();
    if (body.status !== undefined) patch.status = body.status;
    const row = unwrap(await client.from("blood_requests").update(patch)
      .eq("id", decodeURIComponent(requestMatch[1])).select("*").single());
    return requestRecord(row);
  }
  if (requestMatch && method === "DELETE") {
    unwrap(await client.from("blood_requests").delete().eq("id", decodeURIComponent(requestMatch[1])));
    return { ok: true };
  }
  const donorMatch = url.match(/^\/api\/admin\/donors\/([^/]+)$/);
  if (donorMatch && method === "PATCH") {
    const patch = {};
    if (body.name !== undefined) patch.full_name = body.name.trim();
    if (body.city !== undefined) patch.location = body.city.trim();
    if (body.phone !== undefined) patch.phone = body.phone.trim();
    if (body.blood !== undefined) patch.blood_group = body.blood;
    if (body.lastDonation !== undefined) patch.last_donation_date = body.lastDonation;
    if (body.verified !== undefined) patch.is_verified = body.verified;
    if (body.available !== undefined) patch.is_manual_available = body.available;
    const row = unwrap(await client.from("donors").update(patch)
      .eq("id", decodeURIComponent(donorMatch[1])).select("*").single());
    return donorRecord(row);
  }
  if (donorMatch && method === "DELETE") {
    unwrap(await client.rpc("admin_delete_donor", { p_donor_id: decodeURIComponent(donorMatch[1]) }));
    return { ok: true };
  }
  throw new Error(`Unsupported request: ${method} ${url}`);
}
function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[character]));
}
function saveMessage(error) {
  console.error(error);
  toast(error.message || "Something went wrong. Please try again.");
}
function dayCount(date) {
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.max(0, Math.floor((today.getTime() - parsed.getTime()) / 86400000));
}
function donorStatus(donor) {
  const days = dayCount(donor.lastDonation);
  const eligibleByDate = days === null || days >= 90;
  return {
    days,
    eligibleByDate,
    ready: eligibleByDate && donor.available !== false,
    remaining: days === null ? 0 : Math.max(0, 90 - days)
  };
}
function dateLabel(date) {
  return date ? new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {
    day: "numeric", month: "short", year: "numeric"
  }) : "Never donated";
}
function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map(part => part[0] || "").join("").toUpperCase();
}
function statusBadge(donor) {
  const ready = donorStatus(donor).ready;
  return `<span class="badge ${ready ? "ready" : "rest"}">${ready ? "Ready to donate" : "Resting / unavailable"}</span>`;
}
function contactHref(contact) {
  return contact.includes("@") ? `mailto:${encodeURIComponent(contact)}` : `tel:${contact.replace(/[^\d+]/g, "")}`;
}
function donorCard(donor) {
  const status = donorStatus(donor);
  const daysLabel = status.days === null ? "First donation" : `${status.days} days ago`;
  const contact = donor.contact
    ? `<button class="contact" data-contact="${escapeHtml(donor.id)}">Show contact ↗</button>`
    : '<span class="contact">Phone not shared</span>';
  return `<article class="card">
    <div class="cardhead"><div class="person"><span class="avatar" aria-hidden="true">${escapeHtml(initials(donor.name))}</span><div>
      <strong class="name">${escapeHtml(donor.name)}${donor.verified ? ' <span title="Verified donor" aria-label="Verified donor" style="color:#23845c">✓</span>' : ""}</strong>
      <span class="loc">⌖ ${escapeHtml(donor.city)}</span></div></div><span class="blood">${escapeHtml(donor.blood)}</span></div>
    <div class="meta"><span>Last donation<strong>${escapeHtml(dateLabel(donor.lastDonation))}</strong></span><span>Time since<strong>${escapeHtml(daysLabel)}</strong></span></div>
    <div class="cardfoot">${statusBadge(donor)}${contact}</div>
  </article>`;
}
async function renderCards() {
  const generation = ++searchGeneration;
  const homeQuery = `/api/donors?blood=${encodeURIComponent($("hb").value)}&city=${encodeURIComponent($("hc").value.trim())}`;
  const directoryQuery = `/api/donors?blood=${encodeURIComponent($("fb").value)}&city=${encodeURIComponent($("fc").value.trim())}`;
  try {
    const [homeMatches, directoryMatches] = await Promise.all([api(homeQuery), api(directoryQuery)]);
    if (generation !== searchGeneration) return;
    $("homecards").innerHTML = homeMatches.length
      ? homeMatches.slice(0, 3).map(donorCard).join("")
      : "<p>No donors found. Try a nearby city.</p>";
    const sort = $("sort").value;
    if (sort === "ready") directoryMatches.sort((a, b) => Number(donorStatus(b).ready) - Number(donorStatus(a).ready));
    if (sort === "name") directoryMatches.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === "recent") directoryMatches.sort((a, b) =>
      (dayCount(a.lastDonation) ?? -1) - (dayCount(b.lastDonation) ?? -1));
    $("directory").innerHTML = directoryMatches.map(donorCard).join("") || "<p>No donors found. Try a nearby city.</p>";
    $("count").textContent = `Showing ${directoryMatches.length} donor${directoryMatches.length === 1 ? "" : "s"}`;
  } catch (error) {
    if (generation !== searchGeneration) return;
    saveMessage(error);
    $("homecards").innerHTML = `<p role="alert">Could not load donors. ${escapeHtml(error.message)}</p>`;
    $("directory").innerHTML = `<p role="alert">Could not load donors. ${escapeHtml(error.message)}</p>`;
    $("count").textContent = "";
  }
}
function renderStats() {
  const total = Number(statistics?.total_donors || 0);
  const ready = Number(statistics?.ready_donors || 0);
  const resting = Number(statistics?.resting_donors || 0);
  [["total", total], ["ready", ready], ["itotal", total], ["iready", ready],
    ["irest", resting], ["atotal", total], ["aready", ready], ["arest", resting]]
    .forEach(([id, value]) => { $(id).textContent = Number(value).toLocaleString(); });
  $("cities").textContent = Number(statistics?.listed_areas || 0).toLocaleString();
  const readyByGroup = statistics?.ready_by_blood_group || {};
  const counts = groups.map(group => [group, Number(readyByGroup[group] || 0)]);
  const maximum = Math.max(...counts.map(([, count]) => count), 1);
  $("bars").innerHTML = counts.map(([group, count]) =>
    `<div class="bars"><strong style="color:var(--red)">${group}</strong><div class="track"><div class="fill" style="width:${count ? Math.max(8, count / maximum * 100) : 0}%"></div></div><span>${count}</span></div>`
  ).join("");
}
function renderAdmin() {
  const query = $("adminsearch").value.trim().toLowerCase();
  const matches = adminDonors.filter(donor =>
    `${donor.name} ${donor.city} ${donor.blood} ${donor.contact}`.toLowerCase().includes(query));
  $("rows").innerHTML = matches.map(donor => `<tr>
    <td>${escapeHtml(donor.name)}${donor.verified ? " ✓" : ""}<br><small>${escapeHtml(donor.contact)}</small></td>
    <td>${escapeHtml(donor.blood)}</td><td>${escapeHtml(donor.city)}</td>
    <td>${escapeHtml(dateLabel(donor.lastDonation))}</td><td>${statusBadge(donor)}</td>
    <td><button class="link" data-edit="${donor.id}" aria-label="Manage ${escapeHtml(donor.name)}">Manage</button></td>
  </tr>`).join("");
  renderAdminRequests();
}
function renderAdminRequests() {
  let panel = $("requests-admin-panel");
  if (!panel) {
    $("rows").closest(".admin-table").insertAdjacentHTML("afterend", `
      <article class="panel admin-table" id="requests-admin-panel">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:center">
          <h2>Urgent blood requests</h2><button class="btn primary small" id="addrequest">＋ Add request</button>
        </div>
        <div class="tablewrap"><table><thead><tr><th>Blood group</th><th>Location</th><th>Request details</th><th>Status</th><th>Actions</th></tr></thead><tbody id="request-rows"></tbody></table></div>
      </article>`);
    panel = $("requests-admin-panel");
    $("addrequest").addEventListener("click", addRequest);
  }
  $("request-rows").innerHTML = adminRequests.map(request => `<tr>
    <td>${escapeHtml(request.blood)}</td><td>${escapeHtml(request.city)}</td>
    <td>${escapeHtml(request.note || "No details provided")}</td>
    <td>${request.status === "open" ? "Open" : "Resolved"}</td>
    <td><button class="link" data-request="${request.id}" data-next-status="${request.status === "open" ? "resolved" : "open"}">${request.status === "open" ? "Resolve" : "Reopen"}</button>
    <button class="link" data-request-delete="${request.id}" aria-label="Delete request ${request.id}">Delete</button></td>
  </tr>`).join("") || '<tr><td colspan="5">No urgent requests have been posted.</td></tr>';
}
function renderProfile() {
  const donor = ownDonor;
  if (!donor) return;
  $("welcomename").textContent = donor.name.split(/\s+/)[0];
  $("details").innerHTML = [
    ["Full name", donor.name], ["Blood group", donor.blood], ["Email / phone", donor.contact],
    ["Location", donor.city], ["Last donation", dateLabel(donor.lastDonation)]
  ].map(([label, value]) =>
    `<div><small>${label}</small><strong>${escapeHtml(value)}</strong></div>`).join("");
  const status = donorStatus(donor);
  $("eligibility").innerHTML = status.eligibleByDate
    ? `<h2>${status.ready ? "Ready to donate" : "Temporarily unavailable"}</h2><p>${status.ready ? "You meet the 90-day donation interval." : "Your availability is turned off."}</p>`
    : `<h2>Ready in ${status.remaining} days</h2><p>${status.days} days since your last donation. Typical interval is 90 days.</p>`;
  $("available").checked = donor.available !== false;
}
function renderAll() {
  renderStats();
  renderCards();
  if (user?.role === "admin") renderAdmin();
  if (user?.role === "donor") renderProfile();
  syncAuthActions();
  renderPublicRequests();
}
function syncAuthActions() {
  const signedIn = Boolean(user);
  $("login-action").classList.toggle("hidden", signedIn);
  $("logout-action").classList.toggle("hidden", !signedIn);
  $("profile-link").classList.toggle("hidden", user?.role !== "donor");
  document.querySelector('.actions [data-action="register"]').classList.toggle("hidden", signedIn);
}
async function refreshDonors() {
  donors = await api("/api/donors");
  statistics = await api("/api/stats");
  adminDonors = user?.role === "admin" ? await api("/api/admin/donors") : [];
  ownDonor = user?.role === "donor" ? await api("/api/profile") : null;
  renderAll();
}
function renderPublicRequests() {
  const urgent = document.querySelector(".urgent");
  if (!urgent) return;
  let feed = $("request-feed");
  if (!feed) {
    urgent.insertAdjacentHTML("beforeend", '<div id="request-feed" style="margin-top:12px"></div>');
    feed = $("request-feed");
  }
  feed.innerHTML = requests.length
    ? `<strong>Open requests</strong>${requests.map(request => `<div class="activity"><strong>${escapeHtml(request.blood)} needed · ${escapeHtml(request.city)}</strong><small>${escapeHtml(request.note)}</small></div>`).join("")}`
    : '<small>No urgent blood requests are currently posted.</small>';
  const recent = $("recent-activity");
  if (recent) {
    recent.innerHTML = requests.length
      ? requests.slice(0, 4).map(request => `<div class="activity"><strong>${escapeHtml(request.blood)} needed · ${escapeHtml(request.city)}</strong><small>${escapeHtml(request.status === "open" ? "Open request" : "Recently resolved")}</small></div>`).join("")
      : "<small>No recent blood requests.</small>";
  }
}
async function loadAdminRequests() {
  adminRequests = await api("/api/admin/requests");
  renderAdminRequests();
}
function setPage(name) {
  document.querySelectorAll(".page").forEach(section =>
    section.classList.toggle("active", section.dataset.section === name));
  document.querySelectorAll("nav a").forEach(link =>
    link.classList.toggle("active", link.dataset.page === name));
  $("nav").classList.remove("open");
  $("hamb").setAttribute("aria-expanded", "false");
  if (name === "dashboard") renderProfile();
  if (name === "impact") renderStats();
  if (name === "admin") {
    renderAdmin();
    loadAdminRequests().catch(saveMessage);
  }
  window.scrollTo(0, 0);
}
function closeModal() {
  $("backdrop").classList.add("hidden");
  document.body.style.overflow = "";
  if (modalOpener?.isConnected) modalOpener.focus();
}
function openModal(mode) {
  if ($("backdrop").classList.contains("hidden")) modalOpener = document.activeElement;
  modalMode = mode;
  const isRegister = mode === "register";
  const isAdmin = mode === "admin";
  $("mode-label").textContent = isRegister ? "Join our community" : isAdmin ? "Administrator access" : "Welcome back";
  $("modaltitle").textContent = isRegister ? "Become a donor" : isAdmin ? "Admin log in" : "Log in";
  $("modaldesc").textContent = isRegister ? "A few details are all it takes to help someone find you."
    : isAdmin ? "Sign in with an administrator account enabled in Supabase."
      : "Sign in to manage your donor details.";
  $("regfields").classList.toggle("hidden", !isRegister);
  $("loginfields").classList.toggle("hidden", isRegister || isAdmin);
  $("adminfields").classList.toggle("hidden", !isAdmin);
  for (const [id, active] of [["regfields", isRegister], ["loginfields", !isRegister && !isAdmin], ["adminfields", isAdmin]]) {
    $(id).querySelectorAll("input, select").forEach(field => { field.disabled = !active; });
  }
  $("submit").textContent = isRegister ? "Create donor profile →" : isAdmin ? "Sign in to admin →" : "Continue →";
  $("switchline").innerHTML = isRegister ? 'Already a donor? <button data-action="login" class="link">Log in</button>'
    : isAdmin ? "" : 'New to Vitalis? <button data-action="register" class="link">Become a donor</button>';
  $("error").classList.add("hidden");
  $("backdrop").classList.remove("hidden");
  document.body.style.overflow = "hidden";
  const focusSelector = isRegister ? '[name="name"]' : isAdmin ? '[name="adminEmail"]' : '[name="login"]';
  setTimeout(() => $( "authform").querySelector(focusSelector).focus(), 0);
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.add("hidden"), 3500);
}
function showError(message) {
  $("error").textContent = message;
  $("error").classList.remove("hidden");
}
function navigate(name) {
  if (name === "dashboard" && user?.role !== "donor") {
    openModal("login");
    return;
  }
  if (name === "admin") {
    if (user?.role !== "admin") {
      openModal("admin");
      return;
    }
    history.pushState({}, "", "/admin");
  } else {
    history.pushState({}, "", `#${name}`);
  }
  setPage(name);
}
async function submitAuth(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const submit = $("submit");
  submit.disabled = true;
  $("error").classList.add("hidden");
  try {
    if (modalMode === "register") {
      const lastDonation = String(data.get("date") || "");
      const result = await api("/api/register", {
        method: "POST",
        body: JSON.stringify({
          name: data.get("name"), email: data.get("email"), phone: data.get("phone") || "",
          blood: data.get("blood"), city: data.get("city"), lastDonation: lastDonation || null,
          publiclyListed: data.get("publiclyListed") === "on",
          password: data.get("password")
        })
      });
      user = result.session ? result.user : null;
      closeModal();
      if (!result.session) {
        toast("Check your email to confirm your account, then log in.");
        return;
      }
      await refreshDonors();
      navigate("dashboard");
      toast("Profile created. Thank you for joining!");
    } else {
      const isAdmin = modalMode === "admin";
      const result = await api(isAdmin ? "/api/admin/login" : "/api/login", {
        method: "POST",
        body: JSON.stringify({
          [isAdmin ? "email" : "identifier"]: data.get(isAdmin ? "adminEmail" : "login"),
          password: data.get(isAdmin ? "adminPassword" : "loginPassword")
        })
      });
      user = result.user;
      closeModal();
      await refreshDonors();
      if (user.role === "admin") {
        history.pushState({}, "", "/admin");
        setPage("admin");
      } else {
        navigate("dashboard");
      }
      toast(`Welcome back, ${user.name.split(/\s+/)[0]}!`);
    }
  } catch (error) {
    showError(error.message);
  } finally {
    submit.disabled = false;
  }
}
async function updateAdminDonor(id) {
  const donor = adminDonors.find(item => String(item.id) === String(id));
  if (!donor) return;
  const action = prompt('Type "edit", "verify", "date", or "delete".');
  if (!action) return;
  try {
    if (action.toLowerCase() === "delete") {
      if (!confirm(`Remove ${donor.name} from the directory?`)) return;
      await api(`/api/admin/donors/${donor.id}`, { method: "DELETE" });
    } else if (action.toLowerCase() === "verify") {
      await api(`/api/admin/donors/${donor.id}`, {
        method: "PATCH", body: JSON.stringify({ verified: !donor.verified })
      });
    } else if (action.toLowerCase() === "date") {
      const lastDonation = prompt("Last donation date (YYYY-MM-DD), blank for none", donor.lastDonation || "");
      if (lastDonation === null) return;
      await api(`/api/admin/donors/${donor.id}`, {
        method: "PATCH", body: JSON.stringify({ lastDonation: lastDonation || null })
      });
    } else if (action.toLowerCase() === "edit") {
      const name = prompt("Donor full name", donor.name);
      if (name === null) return;
      const city = prompt("City / area", donor.city);
      if (city === null) return;
      const phone = prompt("Phone", donor.phone);
      if (phone === null) return;
      await api(`/api/admin/donors/${donor.id}`, {
        method: "PATCH", body: JSON.stringify({ name: name.trim(), city: city.trim(), phone: phone.trim() })
      });
    } else {
      toast('Choose "edit", "verify", "date", or "delete".');
      return;
    }
    await refreshDonors();
    toast("Donor record updated.");
  } catch (error) { saveMessage(error); }
}
async function addAdminDonor() {
  const name = prompt("Donor full name");
  if (name === null) return;
  const email = prompt("Donor email for the Supabase invitation");
  if (email === null) return;
  const blood = prompt(`Blood group: ${groups.join(", ")}`);
  if (!groups.includes((blood || "").trim().toUpperCase())) return toast("Enter a valid blood group.");
  const city = prompt("City / area");
  if (city === null) return;
  const phone = prompt("Phone number (optional)", "");
  if (phone === null) return;
  const lastDonation = prompt("Last donation date (YYYY-MM-DD, optional)", "");
  if (lastDonation === null) return;
  const publiclyListed = confirm("Has the donor explicitly consented to public listing of their name, phone, blood group, and area? Choose Cancel if not.");
  try {
    await api("/api/admin/donors", {
      method: "POST",
      body: JSON.stringify({
        name: name.trim(),
        email: email.trim(),
        blood: blood.trim().toUpperCase(),
        city: city.trim(),
        phone: phone.trim(),
        lastDonation: lastDonation.trim() || null,
        publiclyListed
      })
    });
    await refreshDonors();
    toast("Invitation sent. Verify the profile after the donor accepts.");
  } catch (error) { saveMessage(error); }
}
async function addRequest() {
  const blood = prompt(`Blood group: ${groups.join(", ")}`);
  if (!groups.includes((blood || "").trim().toUpperCase())) return toast("Enter a valid blood group.");
  const city = prompt("City / area");
  if (!city) return;
  const note = prompt("Request details (avoid sharing patient-identifying information).", "");
  if (note === null) return;
  try {
    await api("/api/admin/requests", {
      method: "POST",
      body: JSON.stringify({ blood: blood.trim().toUpperCase(), city: city.trim(), note: note.trim() })
    });
    adminRequests = await api("/api/admin/requests");
    renderAdminRequests();
    await refreshPublicRequests();
    toast("Urgent request posted.");
  } catch (error) { saveMessage(error); }
}

document.addEventListener("click", event => {
  const action = event.target.closest("[data-action]");
  if (action) {
    if (["register", "login"].includes(action.dataset.action)) openModal(action.dataset.action);
    if (action.dataset.action === "search") navigate("find");
    if (action.dataset.action === "search-home") {
      $("fb").value = $("hb").value;
      $("fc").value = $("hc").value;
      navigate("find");
      renderCards();
    }
  }
  const pageLink = event.target.closest("[data-page]");
  if (pageLink) {
    event.preventDefault();
    navigate(pageLink.dataset.page);
  }
  const contactButton = event.target.closest("[data-contact]");
  if (contactButton) {
    const donor = donors.find(item => String(item.id) === contactButton.dataset.contact);
    if (donor) contactButton.outerHTML = `<a class="contact" href="${escapeHtml(contactHref(donor.contact))}">${escapeHtml(donor.contact)}</a>`;
  }
  const editButton = event.target.closest("[data-edit]");
  if (editButton) updateAdminDonor(editButton.dataset.edit);
  const requestButton = event.target.closest("[data-request]");
  if (requestButton) {
    api(`/api/admin/requests/${requestButton.dataset.request}`, {
      method: "PATCH", body: JSON.stringify({ status: requestButton.dataset.nextStatus })
    }).then(async () => {
      adminRequests = await api("/api/admin/requests");
      renderAdminRequests();
      await refreshPublicRequests();
    }).catch(saveMessage);
  }
  const deleteRequest = event.target.closest("[data-request-delete]");
  if (deleteRequest && confirm("Delete this urgent request?")) {
    api(`/api/admin/requests/${deleteRequest.dataset.requestDelete}`, { method: "DELETE" })
      .then(async () => {
        adminRequests = await api("/api/admin/requests");
        renderAdminRequests();
        await refreshPublicRequests();
      }).catch(saveMessage);
  }
});
document.querySelector('[name="blood"]').innerHTML = '<option value="">Choose</option>' +
  groups.map(group => `<option value="${group}">${group}</option>`).join("");
["hb", "fb"].forEach(id => {
  $(id).innerHTML = '<option value="">All blood groups</option>' +
    groups.map(group => `<option value="${group}">${group}</option>`).join("");
});
["hb", "hc", "fb", "fc", "sort"].forEach(id => $(id).addEventListener("input", renderCards));
$("findbutton").addEventListener("click", renderCards);
$("adminsearch").addEventListener("input", renderAdmin);
$("authform").addEventListener("submit", submitAuth);
$("close").addEventListener("click", closeModal);
$("backdrop").addEventListener("click", event => { if (event.target.id === "backdrop") closeModal(); });
document.addEventListener("keydown", event => {
  if ($("backdrop").classList.contains("hidden")) return;
  if (event.key === "Escape") {
    closeModal();
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [...$("backdrop").querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]')]
    .filter(element => element.getClientRects().length > 0);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});
$("hamb").addEventListener("click", () => {
  $("nav").classList.toggle("open");
  $("hamb").setAttribute("aria-expanded", String($("nav").classList.contains("open")));
});
$("available").addEventListener("change", async event => {
  try {
    await api("/api/profile/availability", { method: "PATCH", body: JSON.stringify({ available: event.target.checked }) });
    await refreshDonors();
    toast("Availability updated.");
  } catch (error) { saveMessage(error); renderProfile(); }
});
$("editprofile").addEventListener("click", async () => {
  const donor = ownDonor;
  if (!donor) return;
  const name = prompt("Full name", donor.name);
  if (name === null) return;
  const city = prompt("City / area", donor.city);
  if (city === null) return;
  const phone = prompt("Phone", donor.phone);
  if (phone === null) return;
  try {
    const result = await api("/api/profile", {
      method: "PATCH", body: JSON.stringify({ name: name.trim(), city: city.trim(), phone: phone.trim() })
    });
    user = result.user;
    await refreshDonors();
    toast("Profile updated.");
  } catch (error) { saveMessage(error); }
});
$("logdonation").addEventListener("click", async () => {
  const date = prompt("Donation date (YYYY-MM-DD)", new Date().toISOString().slice(0, 10));
  if (!date) return;
  try {
    await api("/api/profile/donation", { method: "POST", body: JSON.stringify({ date }) });
    await refreshDonors();
    toast("Donation recorded. Thank you!");
  } catch (error) { saveMessage(error); }
});
$("adddonor").addEventListener("click", addAdminDonor);
$("logout-action").addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
    user = null;
    adminDonors = [];
    adminRequests = [];
    ownDonor = null;
    syncAuthActions();
    history.pushState({}, "", "/");
    setPage("home");
    toast("You have been logged out.");
  } catch (error) { saveMessage(error); }
});
window.addEventListener("popstate", () => routeFromLocation());
window.addEventListener("hashchange", () => routeFromLocation());
function routeFromLocation() {
  const route = location.pathname === "/admin" || location.hash === "#admin" ? "admin"
    : ["find", "impact", "dashboard"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "home";
  if (route === "admin" && user?.role !== "admin") {
    openModal("admin");
    setPage("home");
    return;
  }
  if (route === "dashboard" && user?.role !== "donor") {
    openModal("login");
    setPage("home");
    return;
  }
  setPage(route);
}
async function start() {
  try {
    await initializeSupabase();
    const identity = await api("/api/me");
    user = identity.user;
    const [donorList, requestList, donorStats] = await Promise.all([
      api("/api/donors"), api("/api/requests"), api("/api/stats")
    ]);
    donors = donorList;
    requests = requestList;
    statistics = donorStats;
    adminDonors = user?.role === "admin" ? await api("/api/admin/donors") : [];
    ownDonor = user?.role === "donor" ? await api("/api/profile") : null;
    renderAll();
    routeFromLocation();
  } catch (error) {
    console.error(error);
    $("homecards").innerHTML = `<p role="alert">Could not load the donor directory. ${escapeHtml(error.message)}</p>`;
  }
}
async function refreshPublicRequests() {
  requests = await api("/api/requests");
  renderPublicRequests();
}
start();
