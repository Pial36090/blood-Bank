const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const dataDirectory = path.resolve(process.env.DATA_DIR || "data");
fs.mkdirSync(dataDirectory, { recursive: true });
const database = new DatabaseSync(path.join(dataDirectory, "vitalis.sqlite"));
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS donors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    phone TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    blood TEXT NOT NULL,
    city TEXT NOT NULL,
    last_donation TEXT,
    available INTEGER NOT NULL DEFAULT 1,
    verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    donor_id INTEGER REFERENCES donors(id) ON DELETE CASCADE,
    admin_id INTEGER REFERENCES admins(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    CHECK ((donor_id IS NULL) != (admin_id IS NULL))
  );
  CREATE TABLE IF NOT EXISTS blood_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    blood TEXT NOT NULL,
    city TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS donors_phone_unique ON donors(phone) WHERE phone != '';
`);

const bloodGroups = new Set(["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"]);
const seed = [
  ["Nadia Rahman", "nadia@example.test", "", "O+", "Dhanmondi, Dhaka", "2025-11-18"],
  ["Imran Hossain", "imran@example.test", "", "A-", "Uttara, Dhaka", "2025-08-10"],
  ["Sharmeen Akter", "sharmeen@example.test", "", "B+", "Panchlaish, Chattogram", null],
  ["Tanvir Ahmed", "tanvir@example.test", "", "AB+", "Zindabazar, Sylhet", "2025-10-28"],
  ["Farzana Islam", "farzana@example.test", "", "A+", "Mirpur, Dhaka", "2025-06-02"],
  ["Rafiul Karim", "rafiul@example.test", "", "O-", "Khulshi, Chattogram", "2025-12-01"],
  ["Maliha Chowdhury", "maliha@example.test", "", "B-", "Banani, Dhaka", "2025-09-11"],
  ["Sajid Mahmud", "sajid@example.test", "", "AB-", "Kandirpar, Cumilla", null],
  ["Tasnim Jahan", "tasnim@example.test", "", "O+", "Rajshahi Sadar, Rajshahi", "2025-05-21"]
];
const countDonors = database.prepare("SELECT COUNT(*) AS count FROM donors").get().count;
if (countDonors === 0) {
  const salt = crypto.randomBytes(16).toString("hex");
  const unusableDemoHash = crypto.scryptSync(crypto.randomBytes(32), salt, 64).toString("hex");
  const insert = database.prepare("INSERT INTO donors (name,email,phone,password_hash,password_salt,blood,city,last_donation,verified) VALUES (?,?,?,?,?,?,?,?,1)");
  for (const [name, email, phone, blood, city, date] of seed) {
    insert.run(name, email, phone, unusableDemoHash, salt, blood, city, date);
  }
}

const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
if (adminEmail && adminPassword) {
  if (adminPassword.length < 12) throw new Error("ADMIN_PASSWORD must be at least 12 characters.");
  const existingAdmin = database.prepare("SELECT id FROM admins WHERE email = ?").get(adminEmail);
  if (!existingAdmin) {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(adminPassword, salt, 64).toString("hex");
    database.prepare("INSERT INTO admins (email,password_hash,password_salt) VALUES (?,?,?)").run(adminEmail, hash, salt);
  }
} else {
  console.warn("Admin access is disabled until ADMIN_EMAIL and ADMIN_PASSWORD are configured.");
}
database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());

const limit = new Map();
const cookieName = "vitalis_session";
const secureCookie = process.env.NODE_ENV === "production";
const configuredOrigin = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : null;

function send(response, status, value, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(value));
}
function fail(response, status, message) {
  send(response, status, { error: message });
}
function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", chunk => {
      body += chunk;
      if (body.length > 16_384) {
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        request.destroy();
      }
    });
    request.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(Object.assign(new Error("Invalid JSON request body."), { status: 400 })); }
    });
    request.on("error", reject);
  });
}
function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  try {
    const expectedOrigin = configuredOrigin || `${request.socket.encrypted ? "https" : "http"}://${request.headers.host}`;
    return new URL(origin).origin === expectedOrigin;
  } catch { return false; }
}
function requireSameOrigin(request, response) {
  if (sameOrigin(request)) return true;
  fail(response, 403, "Request origin was not allowed.");
  return false;
}
function requestLimit(request, response) {
  const key = request.socket.remoteAddress || "unknown";
  const now = Date.now();
  const attempts = (limit.get(key) || []).filter(timestamp => now - timestamp < 15 * 60_000);
  if (attempts.length >= 10) {
    fail(response, 429, "Too many sign-in attempts. Try again in 15 minutes.");
    return false;
  }
  attempts.push(now);
  limit.set(key, attempts);
  return true;
}
function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map(part => part.trim().split("=")).filter(pair => pair.length >= 2).map(([key, ...value]) => [key, decodeURIComponent(value.join("="))]));
}
function sessionUser(request) {
  const token = parseCookies(request.headers.cookie)[cookieName];
  if (!token) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const row = database.prepare(`
    SELECT s.donor_id, s.admin_id, s.expires_at, d.name AS donor_name, d.email AS donor_email, a.email AS admin_email
    FROM sessions s LEFT JOIN donors d ON d.id=s.donor_id LEFT JOIN admins a ON a.id=s.admin_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row || row.expires_at <= Date.now()) {
    if (row) database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  if (row.admin_id) return { id: row.admin_id, role: "admin", name: row.admin_email, email: row.admin_email };
  return { id: row.donor_id, role: "donor", name: row.donor_name, email: row.donor_email };
}
function createSession(user, response) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const expires = Date.now() + 8 * 60 * 60_000;
  database.prepare("INSERT INTO sessions (token_hash,donor_id,admin_id,expires_at) VALUES (?,?,?,?)")
    .run(tokenHash, user.role === "donor" ? user.id : null, user.role === "admin" ? user.id : null, expires);
  response.setHeader("Set-Cookie", `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secureCookie ? "; Secure" : ""}`);
}
function clearSession(request, response) {
  const token = parseCookies(request.headers.cookie)[cookieName];
  if (token) database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(crypto.createHash("sha256").update(token).digest("hex"));
  response.setHeader("Set-Cookie", `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie ? "; Secure" : ""}`);
}
function passwordMatches(password, row) {
  const actual = crypto.scryptSync(password, row.password_salt, 64);
  const expected = Buffer.from(row.password_hash, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}
function validDate(date) {
  if (date === null) return true;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date &&
    date <= new Date().toISOString().slice(0, 10);
}
function validProfile(body) {
  return body && typeof body === "object" &&
    typeof body.name === "string" && body.name.trim().length >= 2 && body.name.length <= 100 &&
    typeof body.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email) && body.email.length <= 254 &&
    typeof body.phone === "string" && body.phone.length <= 30 &&
    bloodGroups.has(body.blood) && typeof body.city === "string" && body.city.trim().length >= 2 && body.city.length <= 120 &&
    validDate(body.lastDonation ?? null);
}
function normalizePhone(phone) {
  const digits = phone.replace(/\D/g, "");
  return phone.trim().startsWith("+") ? `+${digits}` : digits;
}
function donorRecord(row) {
  return { id: row.id, name: row.name, blood: row.blood, city: row.city, contact: row.phone || row.email, lastDonation: row.last_donation, available: Boolean(row.available), verified: Boolean(row.verified) };
}
const publicDonors = database.prepare("SELECT id,name,email,phone,blood,city,last_donation,available,verified FROM donors ORDER BY id DESC");
const byDonorId = database.prepare("SELECT id,name,email,phone,password_hash,password_salt,blood,city,last_donation,available,verified FROM donors WHERE id=?");
const byRequestId = database.prepare("SELECT id,blood,city,note,status,created_at AS createdAt FROM blood_requests WHERE id=?");

async function handleApi(request, response, url) {
  const route = `${request.method} ${url.pathname}`;
  if (request.method === "GET" && url.pathname === "/api/donors") {
    return send(response, 200, publicDonors.all().map(donorRecord));
  }
  if (request.method === "GET" && url.pathname === "/api/requests") {
    const records = database.prepare("SELECT id,blood,city,note,status,created_at AS createdAt FROM blood_requests WHERE status='open' ORDER BY created_at DESC LIMIT 10").all();
    return send(response, 200, records);
  }
  if (request.method === "GET" && url.pathname === "/api/me") {
    return send(response, 200, { user: sessionUser(request) });
  }
  if (route === "POST /api/register" || route === "POST /api/login" || route === "POST /api/admin/login") {
    if (!requireSameOrigin(request, response) || !requestLimit(request, response)) return;
    const body = await readBody(request);
    if (route === "POST /api/register") {
      const contact = typeof body.contact === "string" ? body.contact.trim() : "";
      const emailContact = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
      const phoneContact = /^\+?[\d][\d\s().-]{5,29}$/.test(contact);
      const phone = emailContact ? "" : phoneContact ? normalizePhone(contact) : "";
      const email = emailContact ? contact.toLowerCase() : phone ? `phone+${phone.replace(/\D/g, "")}@phone.vitalis.invalid` : "";
      const profile = { ...body, email, phone };
      if (!validProfile(profile) || typeof body.password !== "string" || body.password.length < 12 || body.password.length > 128) {
        return fail(response, 400, "Provide valid profile details and a password of at least 12 characters.");
      }
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = crypto.scryptSync(body.password, salt, 64).toString("hex");
      try {
        const result = database.prepare("INSERT INTO donors (name,email,phone,password_hash,password_salt,blood,city,last_donation) VALUES (?,?,?,?,?,?,?,?)")
          .run(body.name.trim(), email, phone, hash, salt, body.blood, body.city.trim(), body.lastDonation || null);
        const user = { id: Number(result.lastInsertRowid), role: "donor", name: body.name.trim(), email };
        createSession(user, response);
        return send(response, 201, { user });
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return fail(response, 409, "An account with that email or phone already exists.");
        throw error;
      }
    }
    const adminLogin = route === "POST /api/admin/login";
    const table = adminLogin ? "admins" : "donors";
    const identifier = String(adminLogin ? body.email : (body.identifier ?? body.email)).trim();
    let record;
    if (adminLogin) {
      record = database.prepare(`SELECT * FROM ${table} WHERE email = ?`).get(identifier.toLowerCase());
    } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier)) {
      record = database.prepare("SELECT * FROM donors WHERE email = ?").get(identifier.toLowerCase());
    } else {
      record = database.prepare("SELECT * FROM donors WHERE phone = ?").get(normalizePhone(identifier));
    }
    if (!record || typeof body.password !== "string" || body.password.length > 128 ||
        !passwordMatches(body.password, record)) {
      return fail(response, 401, "Email or password is incorrect.");
    }
    const user = adminLogin
      ? { id: record.id, role: "admin", name: record.email, email: record.email }
      : { id: record.id, role: "donor", name: record.name, email: record.email };
    createSession(user, response);
    return send(response, 200, { user });
  }
  if (route === "POST /api/logout") {
    if (!requireSameOrigin(request, response)) return;
    clearSession(request, response);
    return send(response, 200, { ok: true });
  }
  const user = sessionUser(request);
  if (url.pathname.startsWith("/api/admin/")) {
    if (!user || user.role !== "admin") return fail(response, 403, "Administrator access required.");
    if (request.method === "GET" && url.pathname === "/api/admin/donors") {
      return send(response, 200, publicDonors.all().map(donorRecord));
    }
    if (request.method === "GET" && url.pathname === "/api/admin/requests") {
      return send(response, 200, database.prepare("SELECT id,blood,city,note,status,created_at AS createdAt FROM blood_requests ORDER BY created_at DESC").all());
    }
    if (request.method !== "GET" && !requireSameOrigin(request, response)) return;
    if (request.method === "POST" && url.pathname === "/api/admin/requests") {
      const body = await readBody(request);
      if (!bloodGroups.has(body.blood) || typeof body.city !== "string" || body.city.trim().length < 2 ||
          body.city.length > 120 || typeof body.note !== "string" || body.note.length > 500) {
        return fail(response, 400, "Provide a blood group, location, and request note under 500 characters.");
      }
      const result = database.prepare("INSERT INTO blood_requests (blood,city,note) VALUES (?,?,?)")
        .run(body.blood, body.city.trim(), body.note.trim());
      return send(response, 201, byRequestId.get(Number(result.lastInsertRowid)));
    }
    const requestMatch = url.pathname.match(/^\/api\/admin\/requests\/(\d+)$/);
    if (requestMatch) {
      const id = Number(requestMatch[1]);
      if (request.method === "DELETE") {
        database.prepare("DELETE FROM blood_requests WHERE id=?").run(id);
        return send(response, 200, { ok: true });
      }
      if (request.method === "PATCH") {
        const body = await readBody(request);
        const existing = byRequestId.get(id);
        if (!existing) return fail(response, 404, "Blood request not found.");
        const blood = body.blood ?? existing.blood;
        const city = body.city ?? existing.city;
        const note = body.note ?? existing.note;
        const status = body.status ?? existing.status;
        if (!bloodGroups.has(blood) || typeof city !== "string" || city.trim().length < 2 ||
            city.length > 120 || typeof note !== "string" || note.length > 500 ||
            !["open", "resolved"].includes(status)) {
          return fail(response, 400, "Blood request details are invalid.");
        }
        database.prepare("UPDATE blood_requests SET blood=?,city=?,note=?,status=? WHERE id=?")
          .run(blood, city.trim(), note.trim(), status, id);
        return send(response, 200, byRequestId.get(id));
      }
    }
    if (request.method === "POST" && url.pathname === "/api/admin/donors") {
      const body = await readBody(request);
      if (!validProfile({ ...body, email: body.email || "manual@example.test", phone: body.phone || "" })) return fail(response, 400, "Donor profile details are invalid.");
      const email = body.email || `${crypto.randomUUID()}@manual.vitalis.invalid`;
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = crypto.scryptSync(crypto.randomBytes(32), salt, 64).toString("hex");
      try {
        const result = database.prepare("INSERT INTO donors (name,email,phone,password_hash,password_salt,blood,city,last_donation,verified) VALUES (?,?,?,?,?,?,?,?,?)")
          .run(body.name.trim(), email, normalizePhone((body.phone || "").trim()), hash, salt, body.blood, body.city.trim(), body.lastDonation || null, body.verified ? 1 : 0);
        return send(response, 201, donorRecord(byDonorId.get(Number(result.lastInsertRowid))));
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return fail(response, 409, "That email or phone is already in use.");
        throw error;
      }
    }
    const match = url.pathname.match(/^\/api\/admin\/donors\/(\d+)$/);
    if (match) {
      const id = Number(match[1]);
      if (request.method === "DELETE") {
        database.prepare("DELETE FROM donors WHERE id=?").run(id);
        return send(response, 200, { ok: true });
      }
      if (request.method === "PATCH") {
        const body = await readBody(request);
        const donor = byDonorId.get(id);
        if (!donor) return fail(response, 404, "Donor not found.");
        const next = {
          name: body.name ?? donor.name, email: body.email ?? donor.email, phone: body.phone ?? donor.phone,
          blood: body.blood ?? donor.blood, city: body.city ?? donor.city,
          lastDonation: body.lastDonation === undefined ? donor.last_donation : body.lastDonation,
          verified: body.verified === undefined ? Boolean(donor.verified) : body.verified,
          available: body.available === undefined ? Boolean(donor.available) : body.available
        };
        if (!validProfile(next) || typeof next.verified !== "boolean" || typeof next.available !== "boolean") return fail(response, 400, "Donor profile details are invalid.");
        try {
          database.prepare("UPDATE donors SET name=?,email=?,phone=?,blood=?,city=?,last_donation=?,verified=?,available=? WHERE id=?")
            .run(next.name.trim(), next.email.trim().toLowerCase(), normalizePhone(next.phone.trim()), next.blood, next.city.trim(), next.lastDonation || null, Number(next.verified), Number(next.available), id);
        } catch (error) {
          if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return fail(response, 409, "That email or phone is already in use.");
          throw error;
        }
        return send(response, 200, donorRecord(byDonorId.get(id)));
      }
    }
    return fail(response, 404, "Admin endpoint not found.");
  }
  if (url.pathname === "/api/profile" && request.method === "PATCH") {
    if (!user || user.role !== "donor") return fail(response, 401, "Donor sign-in required.");
    if (!requireSameOrigin(request, response)) return;
    const body = await readBody(request);
    const existing = byDonorId.get(user.id);
    const next = { name: body.name ?? existing.name, email: body.email ?? existing.email, phone: body.phone ?? existing.phone, blood: existing.blood, city: body.city ?? existing.city, lastDonation: existing.last_donation };
    if (!validProfile(next)) return fail(response, 400, "Profile details are invalid.");
    try {
      database.prepare("UPDATE donors SET name=?,email=?,phone=?,city=? WHERE id=?").run(next.name.trim(), next.email.trim().toLowerCase(), normalizePhone(next.phone.trim()), next.city.trim(), user.id);
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return fail(response, 409, "That email or phone is already in use.");
      throw error;
    }
    return send(response, 200, { user: { ...user, name: next.name.trim(), email: next.email.trim().toLowerCase() } });
  }
  if (url.pathname === "/api/profile/donation" && request.method === "POST") {
    if (!user || user.role !== "donor") return fail(response, 401, "Donor sign-in required.");
    if (!requireSameOrigin(request, response)) return;
    const body = await readBody(request);
    if (!validDate(body.date) || !body.date) return fail(response, 400, "Enter a valid donation date that is not in the future.");
    database.prepare("UPDATE donors SET last_donation=? WHERE id=?").run(body.date, user.id);
    return send(response, 200, { ok: true });
  }
  if (url.pathname === "/api/profile/availability" && request.method === "PATCH") {
    if (!user || user.role !== "donor") return fail(response, 401, "Donor sign-in required.");
    if (!requireSameOrigin(request, response)) return;
    const body = await readBody(request);
    if (typeof body.available !== "boolean") return fail(response, 400, "Availability must be true or false.");
    database.prepare("UPDATE donors SET available=? WHERE id=?").run(Number(body.available), user.id);
    return send(response, 200, { ok: true });
  }
  return fail(response, 404, "API endpoint not found.");
}

const server = http.createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  try {
    if (url.pathname.startsWith("/api/")) return await handleApi(request, response, url);
    if (request.method !== "GET" && request.method !== "HEAD") return fail(response, 405, "Method not allowed.");
    const pathname = url.pathname === "/" || url.pathname === "/admin" || url.pathname === "/admin/" ? "/index.html" : url.pathname;
    const filename = path.resolve(process.cwd(), `.${decodeURIComponent(pathname)}`);
    if (!filename.startsWith(`${process.cwd()}${path.sep}`) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) return fail(response, 404, "Not found.");
    const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
    response.writeHead(200, { "Content-Type": types[path.extname(filename)] || "application/octet-stream", "Cache-Control": "no-cache" });
    if (request.method === "HEAD") return response.end();
    fs.createReadStream(filename).pipe(response);
  } catch (error) {
    console.error(error);
    if (!response.headersSent) fail(response, error.status || 500, error.status ? error.message : "Server error.");
    else response.destroy();
  }
});
server.listen(port, host, () => console.log(`Vitalis running at http://${host}:${port}`));
