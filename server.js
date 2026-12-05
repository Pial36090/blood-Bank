const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const root = process.cwd();
const maxIdCardSize = 5 * 1024 * 1024;
const idCardTypes = new Map([
  ["image/jpeg", { extension: "jpg", matches: buffer =>
    buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff }],
  ["image/png", { extension: "png", matches: buffer =>
    buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) }],
  ["application/pdf", { extension: "pdf", matches: buffer =>
    buffer.subarray(0, 5).toString("ascii") === "%PDF-" }]
]);
const idCardStorageDir = path.resolve(
  process.env.ID_CARD_STORAGE_DIR || path.join(root, "..", "blood-bank-private-id-cards")
);
const storageDirRelative = path.relative(root, idCardStorageDir);
if (storageDirRelative === "" ||
    (!storageDirRelative.startsWith(`..${path.sep}`) &&
      storageDirRelative !== ".." &&
      !path.isAbsolute(storageDirRelative))) {
  throw new Error("ID_CARD_STORAGE_DIR must be outside the public website directory.");
}

function send(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(value));
}

function supabaseConfig(response) {
  const projectUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publicKey = process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!projectUrl || !publicKey) {
    return send(response, 503, { error: "Supabase URL and a publishable or anon public key must be configured." });
  }

  let url;
  try {
    url = new URL(projectUrl);
  } catch {
    return send(response, 500, { error: "NEXT_PUBLIC_SUPABASE_URL must be a valid HTTPS URL." });
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    return send(response, 500, { error: "NEXT_PUBLIC_SUPABASE_URL must be the project's HTTPS base URL." });
  }

  return send(response, 200, { url: url.origin, publishableKey: publicKey });
}

const bloodGroups = new Set(["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"]);

function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  try {
    const expected = process.env.APP_ORIGIN
      ? new URL(process.env.APP_ORIGIN).origin
      : `${request.socket.encrypted ? "https" : "http"}://${request.headers.host}`;
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

function readJson(request) {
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
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON request body."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

async function readIdCard(request) {
  const contentLength = Number(request.headers["content-length"] || 0);
  if (contentLength > maxIdCardSize) {
    throw Object.assign(new Error("ID card must be 5 MB or smaller."), { status: 413 });
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxIdCardSize) {
      throw Object.assign(new Error("ID card must be 5 MB or smaller."), { status: 413 });
    }
    chunks.push(chunk);
  }
  if (!size) throw Object.assign(new Error("ID card file is empty."), { status: 400 });
  return Buffer.concat(chunks, size);
}

async function saveDonorIdCard(request, response) {
  if (request.method !== "PUT") return send(response, 405, { error: "Method not allowed." });
  if (!sameOrigin(request)) return send(response, 403, { error: "Request origin was not allowed." });

  const projectUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publicKey = process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const authorization = request.headers.authorization || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!projectUrl || !publicKey) {
    return send(response, 503, { error: "Supabase URL and public client key must be configured." });
  }
  if (!accessToken) {
    return send(response, 401, { error: "Donor sign-in is required." });
  }

  const userResponse = await fetch(`${projectUrl}/auth/v1/user`, {
    headers: { apikey: publicKey, Authorization: `Bearer ${accessToken}` }
  });
  if (userResponse.status === 401) return send(response, 401, { error: "Donor session is invalid or expired." });
  if (!userResponse.ok) return send(response, 502, { error: "Could not verify the donor session with Supabase." });
  const authUser = await userResponse.json();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(authUser.id || "")) {
    return send(response, 401, { error: "Donor session is invalid." });
  }

  const profileUrl = new URL("/rest/v1/donors", projectUrl);
  profileUrl.searchParams.set("select", "role");
  profileUrl.searchParams.set("id", `eq.${authUser.id}`);
  const profileResponse = await fetch(profileUrl, {
    headers: { apikey: publicKey, Authorization: `Bearer ${accessToken}` }
  });
  if (profileResponse.status === 401) return send(response, 401, { error: "Donor session is invalid or expired." });
  if (!profileResponse.ok) return send(response, 502, { error: "Could not verify the donor profile with Supabase." });
  const profiles = await profileResponse.json();
  if (!Array.isArray(profiles) || profiles.length !== 1 || profiles[0].role !== "donor") {
    return send(response, 403, { error: "A donor profile is required to upload an ID card." });
  }

  const contentType = (request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  const fileType = idCardTypes.get(contentType);
  if (!fileType) {
    return send(response, 400, { error: "Choose a JPEG, PNG, or PDF ID card." });
  }
  const contents = await readIdCard(request);
  if (!fileType.matches(contents)) {
    return send(response, 400, { error: "The uploaded file does not match its declared type." });
  }

  await fs.promises.mkdir(idCardStorageDir, { recursive: true, mode: 0o700 });
  const filename = `${authUser.id}.${fileType.extension}`;
  const destination = path.join(idCardStorageDir, filename);
  const temporary = path.join(idCardStorageDir, `.${authUser.id}.${crypto.randomUUID()}.tmp`);
  try {
    await fs.promises.writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
    await fs.promises.rename(temporary, destination);
    for (const { extension } of idCardTypes.values()) {
      if (extension !== fileType.extension) {
        await fs.promises.rm(path.join(idCardStorageDir, `${authUser.id}.${extension}`), { force: true });
      }
    }
  } catch (error) {
    try {
      await fs.promises.rm(temporary, { force: true });
    } catch (cleanupError) {
      console.error(cleanupError);
    }
    throw error;
  }

  return send(response, 201, { uploaded: true });
}

function validDate(date) {
  if (date === null || date === "") return true;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date &&
    date <= new Date().toISOString().slice(0, 10);
}

async function createAdminDonorInvite(request, response) {
  if (request.method !== "POST") return send(response, 405, { error: "Method not allowed." });
  if (!sameOrigin(request)) return send(response, 403, { error: "Request origin was not allowed." });

  const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    return send(response, 503, {
      error: "Admin invitations require a Supabase secret key to be set in the server environment."
    });
  }

  const projectUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publicKey = process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const authorization = request.headers.authorization || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!projectUrl || !publicKey || !accessToken) {
    return send(response, 401, { error: "Administrator sign-in is required." });
  }

  const body = await readJson(request);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
  if (!validEmail ||
      typeof body.name !== "string" || body.name.trim().length < 2 || body.name.length > 100 ||
      typeof body.phone !== "string" || body.phone.length > 30 ||
      !bloodGroups.has(body.blood) ||
      typeof body.city !== "string" || body.city.trim().length < 2 || body.city.length > 120 ||
      !validDate(body.lastDonation ?? null) ||
      typeof body.publiclyListed !== "boolean") {
    return send(response, 400, { error: "Donor invitation details are invalid." });
  }

  const userResponse = await fetch(`${projectUrl}/auth/v1/user`, {
    headers: { apikey: publicKey, Authorization: `Bearer ${accessToken}` }
  });
  if (userResponse.status === 401) return send(response, 401, { error: "Administrator session is invalid or expired." });
  if (!userResponse.ok) return send(response, 502, { error: "Could not verify the administrator session with Supabase." });
  const authUser = await userResponse.json();
  if (authUser.app_metadata?.role !== "admin") {
    return send(response, 403, { error: "Administrator access required." });
  }

  const profileUrl = new URL("/rest/v1/donors", projectUrl);
  profileUrl.searchParams.set("select", "role");
  profileUrl.searchParams.set("id", `eq.${authUser.id}`);
  const profileResponse = await fetch(profileUrl, {
    headers: { apikey: publicKey, Authorization: `Bearer ${accessToken}` }
  });
  if (profileResponse.status === 401) {
    return send(response, 401, { error: "Administrator session is invalid or expired." });
  }
  if (!profileResponse.ok) {
    return send(response, 502, { error: "Could not verify the administrator profile with Supabase." });
  }
  const profiles = await profileResponse.json();
  if (!Array.isArray(profiles) || profiles.length !== 1 || profiles[0].role !== "admin") {
    return send(response, 403, { error: "Administrator access required." });
  }

  const inviteUrl = new URL(`${projectUrl}/auth/v1/invite`);
  if (process.env.APP_ORIGIN) inviteUrl.searchParams.set("redirect_to", process.env.APP_ORIGIN);
  const inviteResponse = await fetch(inviteUrl, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      email,
      data: {
        full_name: body.name.trim(),
        phone: body.phone.trim(),
        blood_group: body.blood,
        location: body.city.trim(),
        last_donation_date: body.lastDonation || null,
        publicly_listed: body.publiclyListed
      }
    })
  });
  if (!inviteResponse.ok) {
    const failure = await inviteResponse.json().catch(() => ({}));
    return send(response, inviteResponse.status, {
      error: failure.msg || failure.message || "Supabase could not send the donor invitation."
    });
  }
  return send(response, 201, { invited: true });
}

const server = http.createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https://*.supabase.co wss://*.supabase.co; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );

  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (url.pathname === "/api/config") {
    if (request.method !== "GET") return send(response, 405, { error: "Method not allowed." });
    return supabaseConfig(response);
  }
  if (url.pathname === "/api/profile/id-card") {
    try {
      return await saveDonorIdCard(request, response);
    } catch (error) {
      console.error(error);
      return send(response, error.status || 500, {
        error: error.status ? error.message : "Could not save ID card."
      });
    }
  }
  if (url.pathname === "/api/admin/donors") {
    try {
      return await createAdminDonorInvite(request, response);
    } catch (error) {
      console.error(error);
      return send(response, error.status || 500, {
        error: error.status ? error.message : "Could not create donor invitation."
      });
    }
  }
  if (url.pathname.startsWith("/api/")) return send(response, 404, { error: "API endpoint not found." });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return send(response, 405, { error: "Method not allowed." });
  }

  const adminRoutes = new Set(["/admin", "/admin/", "/admin/login", "/admin/login/"]);
  const pathname = url.pathname === "/"
    ? "/index.html"
    : adminRoutes.has(url.pathname) ? "/admin.html" : url.pathname;
  let filename;
  try {
    filename = path.resolve(root, `.${decodeURIComponent(pathname)}`);
  } catch {
    return send(response, 400, { error: "Invalid path." });
  }
  if (!filename.startsWith(`${root}${path.sep}`) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) {
    return send(response, 404, { error: "Not found." });
  }

  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8"
  };
  response.writeHead(200, {
    "Content-Type": types[path.extname(filename)] || "application/octet-stream",
    "Cache-Control": "no-cache"
  });
  if (request.method === "HEAD") return response.end();
  fs.createReadStream(filename).pipe(response);
});

server.listen(port, host, () => console.log(`Vitalis running at http://${host}:${port}`));
