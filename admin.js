const bloodGroups = ["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"];
const $ = id => document.getElementById(id);
const donorColumns = "id,full_name,phone,blood_group,location,last_donation_date,is_manual_available,is_verified,publicly_listed,role,created_at";
let client;
let adminUser;
let donors = [];
let requests = [];
let donorDialogMode = "edit";
let requestDialogMode = "create";
let toastTimer;

function unwrap(result) {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[character]));
}

function report(error, target = "dashboard-error") {
  console.error(error);
  const message = error?.message || "Something went wrong. Please try again.";
  $(target).textContent = message;
  $(target).classList.remove("hidden");
}

function notify(message, error = false) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.toggle("error", error);
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3600);
}

function dayCount(date) {
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  const todayUtc = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  return Math.floor((todayUtc - parsed.getTime()) / 86400000);
}

function donorIsReady(donor) {
  const days = dayCount(donor.last_donation_date);
  return donor.role === "donor" &&
    donor.is_manual_available !== false &&
    (days === null || days >= 90);
}

function dateLabel(date) {
  if (!date) return "Never donated";
  const parsed = new Date(`${date}T00:00:00`);
  return Number.isNaN(parsed.getTime())
    ? "Unknown"
    : parsed.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function relativeDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function initials(name) {
  return String(name || "Donor").trim().split(/\s+/).slice(0, 2).map(part => part[0] || "").join("").toUpperCase();
}

async function initialize() {
  const response = await fetch("/api/config", { cache: "no-store" });
  const config = await response.json();
  if (!response.ok) throw new Error(config.error || `Configuration request failed (${response.status}).`);
  if (!window.supabase?.createClient) throw new Error("Supabase client library did not load. Check your internet connection and reload.");
  client = window.supabase.createClient(config.url, config.publishableKey);

  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  if (data.session?.user) {
    try {
      await authorize(data.session.user);
      await showDashboard();
    } catch (authError) {
      showLogin(authError.message);
    }
  }

  client.auth.onAuthStateChange(event => {
    if (event === "SIGNED_OUT") {
      adminUser = null;
      donors = [];
      requests = [];
      $("admin-app").classList.add("hidden");
      $("login-view").classList.remove("hidden");
      $("admin-email").textContent = "";
      $("admin-name").textContent = "Administrator";
      $("donor-rows").replaceChildren();
      $("request-rows").replaceChildren();
      $("blood-chart").replaceChildren();
      $("activity-list").replaceChildren();
      $("overview-request-list").replaceChildren();
      $("skip-link").href = "#login-view";
    }
  });
}

async function authorize(authUser) {
  if (authUser.app_metadata?.role !== "admin") {
    throw new Error("This account is not authorized for the administrator portal.");
  }
  const profile = unwrap(await client.from("donors").select("role").eq("id", authUser.id).maybeSingle());
  if (profile?.role !== "admin") {
    throw new Error("Your donor profile is not assigned the admin role. Ask an existing administrator to configure access.");
  }
  adminUser = authUser;
}

function showLogin(message = "") {
  $("admin-app").classList.add("hidden");
  $("login-view").classList.remove("hidden");
  document.title = "Vitalis Admin";
  $("skip-link").href = "#login-view";
  $("login-error").textContent = message;
  $("login-error").classList.toggle("hidden", !message);
}

async function showDashboard() {
  $("login-view").classList.add("hidden");
  $("admin-app").classList.remove("hidden");
  $("skip-link").href = "#dashboard-main";
  $("admin-email").textContent = adminUser.email || "";
  $("admin-name").textContent = adminUser.user_metadata?.full_name || "Administrator";
  $("dashboard-error").classList.add("hidden");
  changeView("overview");
  try {
    await loadDashboard();
    await loadWebsiteSettings();
  } catch (error) {
    report(error);
  }
}

async function loadDashboard() {
  $("dashboard-error").classList.add("hidden");
  const [donorResult, requestResult] = await Promise.all([
    client.from("donors").select(donorColumns).order("created_at", { ascending: false }),
    client.from("blood_requests").select("*").order("created_at", { ascending: false })
  ]);
  donors = unwrap(donorResult) || [];
  requests = unwrap(requestResult) || [];
  renderOverview();
  renderDonors();
  renderRequests();
}

function changeView(name) {
  document.querySelectorAll(".admin-view").forEach(panel =>
    panel.classList.toggle("active", panel.dataset.panel === name));
  document.querySelectorAll(".side-link").forEach(button =>
    button.classList.toggle("active", button.dataset.view === name));
  const titles = { overview: "Overview", donors: "Donor management", requests: "Blood requests", content: "Website content" };
  document.title = `${titles[name] || "Admin"} · Vitalis Admin`;
  $("dashboard-main").scrollIntoView({ block: "start" });
}

function renderOverview() {
  const memberDonors = donors.filter(donor => donor.role === "donor");
  const readyCount = memberDonors.filter(donorIsReady).length;
  const openRequests = requests.filter(request => request.status === "open");
  $("metric-total").textContent = memberDonors.length.toLocaleString();
  $("metric-ready").textContent = readyCount.toLocaleString();
  $("metric-resting").textContent = (memberDonors.length - readyCount).toLocaleString();
  $("metric-review").textContent = memberDonors.filter(donor => !donor.is_verified).length.toLocaleString();

  const readyByGroup = bloodGroups.map(group => [
    group,
    memberDonors.filter(donor => donor.blood_group === group && donorIsReady(donor)).length
  ]);
  const maximum = Math.max(1, ...readyByGroup.map(([, count]) => count));
  $("blood-chart").innerHTML = readyByGroup.map(([group, count]) => `
    <div class="blood-row"><strong class="blood-type">${group}</strong>
      <div class="blood-track" role="img" aria-label="${group}: ${count} ready donors">
        <div class="blood-fill" style="width:${count ? Math.max(5, count / maximum * 100) : 0}%"></div>
      </div><span class="blood-count">${count}</span>
    </div>`).join("");

  const activity = [
    ...memberDonors.slice(0, 3).map(donor => ({
      date: donor.created_at, title: `${donor.full_name} joined the donor directory`,
      detail: `${donor.blood_group} · ${donor.location}`, icon: "♧"
    })),
    ...requests.slice(0, 3).map(request => ({
      date: request.created_at, title: `${request.blood_group} blood requested`,
      detail: `${request.city_area} · ${request.status}`, icon: "＋"
    }))
  ].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0, 5);
  $("activity-list").innerHTML = activity.map(item => `
    <div class="activity-item"><span class="activity-mark" aria-hidden="true">${item.icon}</span>
      <div class="activity-copy"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.detail)} · ${escapeHtml(relativeDate(item.date))}</small></div>
    </div>`).join("") || '<div class="empty-state">Activity will appear here as the community grows.</div>';

  $("overview-request-list").innerHTML = openRequests.slice(0, 3).map(request => `
    <div class="request-chip"><strong>${escapeHtml(request.blood_group)} needed · ${escapeHtml(request.city_area)}</strong>
      <small>${escapeHtml(request.note || "No additional details")} · ${escapeHtml(relativeDate(request.created_at))}</small>
    </div>`).join("") || '<div class="empty-state">There are no open blood requests.</div>';
}

function renderDonors() {
  const query = $("donor-search").value.trim().toLowerCase();
  const status = $("donor-status-filter").value;
  const matches = donors.filter(donor => donor.role === "donor" &&
    (status === "all" || (status === "verified" ? donor.is_verified : !donor.is_verified)) &&
    `${donor.full_name} ${donor.phone} ${donor.blood_group} ${donor.location} ${donor.role}`
      .toLowerCase().includes(query));
  $("donor-result-count").textContent = `${matches.length} account${matches.length === 1 ? "" : "s"}`;
  $("donor-rows").innerHTML = matches.map(donor => {
    const ready = donorIsReady(donor);
    const canManage = donor.role === "donor";
    return `<tr>
      <td><div class="donor-cell"><span class="donor-avatar" aria-hidden="true">${escapeHtml(initials(donor.full_name))}</span><div><strong>${escapeHtml(donor.full_name)}</strong><small>${escapeHtml(donor.phone || "No phone provided")}</small></div></div></td>
      <td><span class="blood-tag">${escapeHtml(donor.blood_group)}</span></td>
      <td>${escapeHtml(donor.location)}</td>
      <td>${escapeHtml(dateLabel(donor.last_donation_date))}</td>
      <td><span class="status-tag ${ready ? "" : "rest"}">${ready ? "Ready" : "Resting"}</span></td>
      <td><span class="verify-tag ${donor.is_verified ? "yes" : "no"}">${donor.is_verified ? "Verified" : "Needs review"}</span></td>
      <td><span class="visibility-tag ${donor.publicly_listed ? "listed" : ""}">${donor.publicly_listed ? "Listed publicly" : "Private"}</span></td>
      <td><div class="row-actions">${canManage
        ? `${donor.is_verified ? "" : `<button class="row-action" type="button" data-approve-donor="${escapeHtml(donor.id)}">Approve</button><button class="row-action danger" type="button" data-reject-donor="${escapeHtml(donor.id)}">Reject</button>`}<button class="row-action" type="button" data-edit-donor="${escapeHtml(donor.id)}">Edit</button><button class="row-action danger" type="button" data-delete-donor="${escapeHtml(donor.id)}">Delete</button>`
        : '<span class="verify-tag">Admin account</span>'}</div></td>
    </tr>`;
  }).join("") || '<tr><td class="empty-state" colspan="8">No donor accounts match this search.</td></tr>';
}

function renderRequests() {
  $("request-rows").innerHTML = requests.map(request => `
    <tr>
      <td><span class="blood-tag">${escapeHtml(request.blood_group)}</span></td>
      <td>${escapeHtml(request.city_area)}</td>
      <td>${escapeHtml(request.note || "No details provided")}</td>
      <td>${escapeHtml(relativeDate(request.created_at))}</td>
      <td><span class="status-tag ${request.status === "open" ? "" : "rest"}">${request.status === "open" ? "Open" : "Resolved"}</span></td>
      <td><div class="row-actions">
        <button class="row-action" type="button" data-edit-request="${escapeHtml(request.id)}">Edit</button>
        <button class="row-action" type="button" data-toggle-request="${escapeHtml(request.id)}">${request.status === "open" ? "Resolve" : "Reopen"}</button>
        <button class="row-action danger" type="button" data-delete-request="${escapeHtml(request.id)}">Delete</button>
      </div></td>
    </tr>`).join("") || '<tr><td class="empty-state" colspan="6">No blood requests have been posted.</td></tr>';
  renderOverview();
}

function openDonorDialog(mode, donor = null) {
  donorDialogMode = mode;
  const form = $("donor-form");
  form.reset();
  form.elements.id.value = donor?.id || "";
  form.elements.name.value = donor?.full_name || "";
  form.elements.email.value = "";
  form.elements.blood.value = donor?.blood_group || "";
  form.elements.phone.value = donor?.phone || "";
  form.elements.city.value = donor?.location || "";
  form.elements.lastDonation.value = donor?.last_donation_date || "";
  form.elements.available.checked = donor ? donor.is_manual_available : true;
  form.elements.publiclyListed.checked = donor?.publicly_listed || false;
  form.elements.verified.checked = donor?.is_verified || false;
  form.elements.email.required = mode === "invite";
  $("invite-email-field").classList.toggle("hidden", mode !== "invite");
  $("donor-dialog-kicker").textContent = mode === "invite" ? "NEW DONOR ACCOUNT" : "DONOR PROFILE";
  $("donor-dialog-title").textContent = mode === "invite" ? "Invite a donor" : "Edit donor profile";
  $("donor-save").textContent = mode === "invite" ? "Send invitation" : "Save changes";
  $("donor-form-error").classList.add("hidden");
  $("donor-dialog").showModal();
}

function openRequestDialog(mode, request = null) {
  requestDialogMode = mode;
  const form = $("request-form");
  form.reset();
  form.elements.id.value = request?.id || "";
  form.elements.blood.value = request?.blood_group || "";
  form.elements.city.value = request?.city_area || "";
  form.elements.note.value = request?.note || "";
  $("request-dialog-title").textContent = mode === "edit" ? "Edit blood request" : "Post blood request";
  $("request-save").textContent = mode === "edit" ? "Save changes" : "Post request";
  $("request-form-error").classList.add("hidden");
  $("request-dialog").showModal();
}

async function saveDonor(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = {
    name: form.elements.name.value.trim(),
    blood: form.elements.blood.value,
    phone: form.elements.phone.value.trim(),
    city: form.elements.city.value.trim(),
    lastDonation: form.elements.lastDonation.value || null,
    available: form.elements.available.checked,
    publiclyListed: form.elements.publiclyListed.checked,
    verified: form.elements.verified.checked
  };
  const button = $("donor-save");
  button.disabled = true;
  $("donor-form-error").classList.add("hidden");
  try {
    if (donorDialogMode === "invite") {
      const session = unwrap(await client.auth.getSession()).session;
      if (!session?.access_token) throw new Error("Administrator sign-in is required.");
      const response = await fetch("/api/admin/donors", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ ...body, email: form.elements.email.value.trim() })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Invitation failed (${response.status}).`);
      notify("Invitation sent. The donor profile will appear after the invitation is accepted.");
    } else {
      const updated = unwrap(await client.from("donors").update({
        full_name: body.name,
        blood_group: body.blood,
        phone: body.phone,
        location: body.city,
        last_donation_date: body.lastDonation,
        is_manual_available: body.available,
        publicly_listed: body.publiclyListed,
        is_verified: body.verified
      }).eq("id", form.elements.id.value).select(donorColumns).single());
      const index = donors.findIndex(donor => donor.id === updated.id);
      if (index >= 0) donors[index] = updated;
      notify("Donor profile updated.");
    }
    $("donor-dialog").close();
    renderOverview();
    renderDonors();
  } catch (error) {
    report(error, "donor-form-error");
  } finally {
    button.disabled = false;
  }
}

async function saveRequest(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const values = {
    blood_group: form.elements.blood.value,
    city_area: form.elements.city.value.trim(),
    note: form.elements.note.value.trim()
  };
  const button = $("request-save");
  button.disabled = true;
  $("request-form-error").classList.add("hidden");
  try {
    if (requestDialogMode === "edit") {
      unwrap(await client.from("blood_requests").update(values)
        .eq("id", form.elements.id.value).select("*").single());
      notify("Blood request updated.");
    } else {
      unwrap(await client.from("blood_requests").insert({ ...values, created_by: adminUser.id }).select("*").single());
      notify("Blood request posted.");
    }
    $("request-dialog").close();
    await loadDashboard();
  } catch (error) {
    report(error, "request-form-error");
  } finally {
    button.disabled = false;
  }
}

async function handleTableAction(target) {
  if (target.dataset.approveDonor || target.dataset.rejectDonor) {
    const id = target.dataset.approveDonor || target.dataset.rejectDonor;
    const approved = Boolean(target.dataset.approveDonor);
    try {
      const update = { is_verified: approved };
      if (!approved) update.publicly_listed = false;
      unwrap(await client.from("donors").update(update).eq("id", id));
      await loadDashboard();
      notify(approved ? "Registration approved." : "Registration rejected.");
    } catch (error) {
      report(error);
    }
  } else if (target.dataset.editDonor) {
    const donor = donors.find(item => item.id === target.dataset.editDonor);
    if (donor) openDonorDialog("edit", donor);
  } else if (target.dataset.deleteDonor) {
    const donor = donors.find(item => item.id === target.dataset.deleteDonor);
    if (!donor || !window.confirm(`Permanently remove ${donor.full_name}'s account? This cannot be undone.`)) return;
    try {
      unwrap(await client.rpc("admin_delete_donor", { p_donor_id: donor.id }));
      await loadDashboard();
      notify("Donor account deleted.");
    } catch (error) {
      report(error);
    }

    async function loadWebsiteSettings() {
      const result = await client.from("website_settings").select("key,value").order("key");
      const settings = unwrap(result) || [];
      settings.forEach(setting => {
        const field = $(`setting-${setting.key}`);
        if (field) field.value = setting.value || "";
      });
    }

    async function saveWebsiteSettings(event) {
      event.preventDefault();
      const form = event.currentTarget;
      const button = $("settings-save");
      button.disabled = true;
      try {
        const rows = [...form.elements]
          .filter(element => element.name)
          .map(element => ({ key: element.name, value: element.value.trim(), updated_at: new Date().toISOString() }));
        unwrap(await client.from("website_settings").upsert(rows, { onConflict: "key" }));
        notify("Website content saved.");
      } catch (error) {
        report(error, "settings-form-error");
      } finally {
        button.disabled = false;
      }
    }
  } else if (target.dataset.editRequest) {
    const request = requests.find(item => item.id === target.dataset.editRequest);
    if (request) openRequestDialog("edit", request);
  } else if (target.dataset.toggleRequest) {
    const request = requests.find(item => item.id === target.dataset.toggleRequest);
    if (!request) return;
    try {
      unwrap(await client.from("blood_requests").update({
        status: request.status === "open" ? "resolved" : "open"
      }).eq("id", request.id));
      await loadDashboard();
      notify(request.status === "open" ? "Request marked as resolved." : "Request reopened.");
    } catch (error) {
      report(error);
    }
  } else if (target.dataset.deleteRequest) {
    if (!window.confirm("Permanently delete this blood request?")) return;
    try {
      unwrap(await client.from("blood_requests").delete().eq("id", target.dataset.deleteRequest));
      await loadDashboard();
      notify("Blood request deleted.");
    } catch (error) {
      report(error);
    }
  }
}

$("admin-login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $("login-submit");
  button.disabled = true;
  $("login-error").classList.add("hidden");
  try {
    const result = unwrap(await client.auth.signInWithPassword({
      email: form.elements.email.value.trim(),
      password: form.elements.password.value
    }));
    await authorize(result.user);
    await showDashboard();
  } catch (error) {
    adminUser = null;
    let message = error.message || "Sign in failed.";
    try {
      const current = unwrap(await client.auth.getSession()).session;
      if (current) unwrap(await client.auth.signOut());
    } catch (cleanupError) {
      console.error(cleanupError);
      message += ` Could not clear the rejected session: ${cleanupError.message}`;
    }
    $("login-error").textContent = message;
    $("login-error").classList.remove("hidden");
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll("[data-view]").forEach(button =>
  button.addEventListener("click", () => changeView(button.dataset.view)));
document.addEventListener("click", event => {
  const action = event.target.closest("[data-edit-donor],[data-delete-donor],[data-approve-donor],[data-reject-donor],[data-edit-request],[data-toggle-request],[data-delete-request]");
  if (action) handleTableAction(action);
  const closeButton = event.target.closest("[data-close-dialog]");
  if (closeButton) $(closeButton.dataset.closeDialog).close();
});
$("donor-search").addEventListener("input", renderDonors);
$("donor-status-filter").addEventListener("change", renderDonors);
$("invite-donor-open").addEventListener("click", () => openDonorDialog("invite"));
$("donor-form").addEventListener("submit", saveDonor);
$("add-request-open").addEventListener("click", () => openRequestDialog("create"));
$("request-form").addEventListener("submit", saveRequest);
$("website-settings-form").addEventListener("submit", saveWebsiteSettings);
[$("logout-button"), $("mobile-logout")].forEach(button => button.addEventListener("click", async () => {
  try {
    unwrap(await client.auth.signOut());
  } catch (error) {
    report(error);
  }
}));

initialize().catch(error => {
  report(error, "login-error");
  $("login-view").classList.remove("hidden");
  $("login-submit").disabled = true;
});
