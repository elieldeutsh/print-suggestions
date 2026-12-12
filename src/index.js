// Print suggestions: a Cloudflare Worker.
// Visitors suggest or upload 3D prints. A submission is held until the
// submitter confirms their email (or their email is on the owner's allowlist),
// then it becomes a GitHub issue, with attached files committed to the repo.
// Business details live in site.config.json (copy site.config.example.json).

import { Buffer } from "node:buffer";
import siteConfig from "../site.config.json";

const PENDING_TTL = 60 * 60 * 48; // unconfirmed submissions expire after 48 h
const HTML_PAGES = { "/": "/", "/index.html": "/", "/admin": "/admin", "/admin.html": "/admin" };

// Settings come from site.config.json; a Worker var of the same name in
// SCREAMING_SNAKE_CASE (e.g. GITHUB_REPO) overrides it at deploy time.
function cfg(env) {
  const c = { ...siteConfig };
  const pick = (key, envKey) => { if (env[envKey] !== undefined && env[envKey] !== "") c[key] = env[envKey]; };
  pick("githubRepo", "GITHUB_REPO");
  pick("githubBranch", "GITHUB_BRANCH");
  pick("emailFrom", "EMAIL_FROM");
  pick("businessName", "BUSINESS_NAME");
  pick("turnstileSiteKey", "TURNSTILE_SITE_KEY");
  if (typeof c.issueLabels === "string") c.issueLabels = c.issueLabels.split(",");
  if (env.ISSUE_LABELS) c.issueLabels = env.ISSUE_LABELS.split(",");
  c.issueLabels = (c.issueLabels || []).map((x) => String(x).trim()).filter(Boolean);
  c.maxFiles = Number(env.MAX_FILES || c.maxFiles || 5);
  c.maxTotalBytes = Number(env.MAX_TOTAL_MB || c.maxTotalMB || 15) * 1024 * 1024;
  c.rateLimitPerHour = Number(env.RATE_LIMIT_PER_HOUR || c.rateLimitPerHour || 5);
  c.rememberConfirmedDays = Number(env.REMEMBER_CONFIRMED_DAYS ?? c.rememberConfirmedDays ?? 90);
  if (env.HIDE_EMAIL_IN_ISSUE === "true") c.showEmailInIssue = false;
  c.businessName = c.businessName || "Print suggestions";
  return c;
}
const ALLOWED_EXT = [
  "stl", "3mf", "obj", "step", "stp", "f3d", "scad", "gcode",
  "png", "jpg", "jpeg", "gif", "webp", "heic", "pdf", "txt", "zip",
];
const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/config" && request.method === "GET") {
        const c = cfg(env);
        return json({ turnstileSiteKey: c.turnstileSiteKey || null, maxFiles: c.maxFiles, maxTotalMB: c.maxTotalBytes / 1048576 });
      }
      if (HTML_PAGES[url.pathname] && request.method === "GET") {
        return await renderTemplate(request, env, HTML_PAGES[url.pathname]);
      }
      if (url.pathname === "/api/submit" && request.method === "POST") {
        return await handleSubmit(request, env);
      }
      if (url.pathname === "/confirm" && request.method === "GET") {
        return confirmPage(env, url.searchParams.get("t") || "");
      }
      if (url.pathname === "/confirm" && request.method === "POST") {
        const form = await request.formData();
        return await handleConfirm(env, String(form.get("t") || ""), url);
      }
      if (url.pathname.startsWith("/api/admin/")) {
        return await handleAdmin(request, env, url);
      }
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err && err.stack ? err.stack : err);
      if (url.pathname.startsWith("/api/")) {
        return json({ error: "Something went wrong on our side. Please try again later." }, 500);
      }
      return page(env, "Something went wrong", "<p>Please try again later.</p>", 500);
    }
  },
};

// ---------- Submit ----------

async function handleSubmit(request, env) {
  const form = await request.formData();

  // Honeypot: real people never fill this hidden field.
  if (String(form.get("website") || "").trim()) {
    return json({ status: "pending" });
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  // Turnstile: once a site key is configured the check is required, and a
  // missing secret blocks submissions rather than silently skipping the check.
  if (cfg(env).turnstileSiteKey || env.TURNSTILE_SECRET) {
    if (!env.TURNSTILE_SECRET) {
      console.error("turnstileSiteKey is set but the TURNSTILE_SECRET secret is missing");
      return json({ error: "The spam check isn't set up yet. Please try again later." }, 503);
    }
    const ok = await verifyTurnstile(env, String(form.get("cf-turnstile-response") || ""), ip);
    if (!ok) return json({ error: "The spam check failed. Please reload the page and try again." }, 400);
  }

  const sub = {
    name: clean(form.get("name"), 80),
    email: clean(form.get("email"), 200).toLowerCase(),
    instagram: clean(form.get("instagram"), 60).replace(/^@/, ""),
    kind: form.get("kind") === "upload" ? "upload" : "suggestion",
    title: clean(form.get("title"), 120),
    description: clean(form.get("description"), 5000, true),
    links: clean(form.get("links"), 2000, true)
      .split(/\s+/)
      .filter((l) => /^https?:\/\/\S+$/i.test(l))
      .slice(0, 10),
    createdAt: new Date().toISOString(),
    files: [],
  };

  if (!sub.title) return json({ error: "Please give your print a title." }, 400);
  if (!sub.description && sub.links.length === 0 && form.getAll("files").every((f) => !f || !f.size)) {
    return json({ error: "Please add a description, a link or a file." }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sub.email)) {
    return json({ error: "Please enter a valid email address." }, 400);
  }

  if (!(await rateLimit(env, "email:" + sub.email)) || !(await rateLimit(env, "ip:" + ip))) {
    return json({ error: "Too many submissions. Please try again in an hour." }, 429);
  }

  const id = crypto.randomUUID();
  const files = form.getAll("files").filter((f) => f && typeof f === "object" && f.size > 0);
  const c = cfg(env);
  if (files.length > c.maxFiles) return json({ error: `Please attach at most ${c.maxFiles} files.` }, 400);
  let total = 0;
  for (const f of files) total += f.size;
  if (total > c.maxTotalBytes) {
    return json({ error: `Files are too large. The limit is ${c.maxTotalBytes / 1048576} MB in total; share a link for bigger files.` }, 400);
  }
  for (const [i, f] of files.entries()) {
    let name = safeFilename(f.name || `file-${i + 1}`);
    if (sub.files.some((x) => x.name === name)) name = `${i + 1}-${name}`;
    const ext = name.split(".").pop().toLowerCase();
    if (!ALLOWED_EXT.includes(ext)) {
      return json({ error: `File type .${ext} isn't accepted. Allowed: ${ALLOWED_EXT.join(", ")}.` }, 400);
    }
    await env.SUBMISSIONS.put(`file:${id}:${i}`, await f.arrayBuffer(), { expirationTtl: PENDING_TTL });
    sub.files.push({ name, size: f.size });
  }

  const trusted = await isTrusted(env, sub.email);
  if (trusted) {
    const issue = await publish(env, id, sub, trusted);
    return json({ status: "published", issue: env.SHOW_ISSUE_LINK === "true" ? issue.html_url : undefined });
  }

  await env.SUBMISSIONS.put(`sub:${id}`, JSON.stringify(sub), { expirationTtl: PENDING_TTL });
  const token = randomToken();
  await env.SUBMISSIONS.put(`confirm:${token}`, id, { expirationTtl: PENDING_TTL });
  const link = `${new URL(request.url).origin}/confirm?t=${token}`;
  await sendConfirmEmail(env, c, sub, link);
  return json({ status: "pending" });
}

// ---------- Confirm ----------

// The emailed link opens a page with a button, so that mail scanners that
// pre-open links can't confirm on the person's behalf.
async function confirmPage(env, token) {
  const id = token && (await env.SUBMISSIONS.get(`confirm:${token}`));
  if (!id) return page(env, "Link expired", "<p>This confirmation link is invalid or has expired. Please submit again.</p>", 404);
  return page(env, 
    "Confirm your submission",
    `<p>One click and your print goes to ${esc(cfg(env).businessName)}.</p>
     <form method="post" action="/confirm"><input type="hidden" name="t" value="${esc(token)}">
     <button type="submit">Confirm my submission</button></form>`
  );
}

async function handleConfirm(env, token, url) {
  const id = token && (await env.SUBMISSIONS.get(`confirm:${token}`));
  if (!id) return page(env, "Link expired", "<p>This confirmation link is invalid or has expired. Please submit again.</p>", 404);
  const raw = await env.SUBMISSIONS.get(`sub:${id}`);
  if (!raw) return page(env, "Link expired", "<p>This submission has expired. Please submit again.</p>", 404);
  const sub = JSON.parse(raw);
  await publish(env, id, sub, "email");
  await env.SUBMISSIONS.delete(`confirm:${token}`);
  // Remember the confirmed email so their next submissions skip the email step.
  const days = cfg(env).rememberConfirmedDays;
  if (days > 0) {
    await env.SUBMISSIONS.put(`verified:${sub.email}`, "1", { expirationTtl: days * 86400 });
  }
  return page(env, "Thanks!", `<p>Your submission <b>${esc(sub.title)}</b> is in. Thanks for the idea!</p><p><a href="/">Suggest another print</a></p>`);
}

// ---------- Publish to GitHub ----------

async function publish(env, id, sub, via) {
  const c = cfg(env);
  const repo = c.githubRepo;
  const folder = `${env.FILES_DIR || "submissions"}/${sub.createdAt.slice(0, 10)}-${id.slice(0, 8)}`;
  const branch = c.githubBranch || "main";
  const fileLines = [];
  for (const [i, f] of sub.files.entries()) {
    const data = await env.SUBMISSIONS.get(`file:${id}:${i}`, "arrayBuffer");
    if (!data) continue;
    const path = `${folder}/${f.name}`;
    await github(env, `/repos/${repo}/contents/${encodePath(path)}`, "PUT", {
      message: `Add file from print submission: ${sub.title}`,
      content: Buffer.from(data).toString("base64"),
      branch,
    });
    const blob = `https://github.com/${repo}/blob/${branch}/${encodePath(path)}`;
    const ext = f.name.split(".").pop().toLowerCase();
    fileLines.push(
      IMAGE_EXT.includes(ext)
        ? `- [${f.name}](${blob}) (${kb(f.size)})\n\n  ![${f.name}](${blob}?raw=true)`
        : `- [${f.name}](${blob}) (${kb(f.size)})`
    );
  }

  const viaText = { email: "confirmed email", allowlist: "allowlist", verified: "previously confirmed email" }[via] || via;
  const header = [
    `**From:** ${md(sub.name || "(no name)")}${sub.instagram ? ` · Instagram [@${md(sub.instagram)}](https://instagram.com/${encodeURIComponent(sub.instagram)})` : ""}`,
    c.showEmailInIssue === false ? null : `**Email:** ${md(sub.email)}`,
    `**Type:** ${sub.kind === "upload" ? "Upload (their own file)" : "Suggestion"}`,
    `**Verified by:** ${viaText}`,
    `**Submitted:** ${sub.createdAt}`,
  ].filter((l) => l !== null).join("  \n");
  const body = [
    header,
    "",
    "### Description",
    sub.description ? quote(sub.description) : "_None_",
    "",
    "### Links",
    sub.links.length ? sub.links.map((l) => `- ${l}`).join("\n") : "_None_",
    "",
    "### Files",
    fileLines.length ? fileLines.join("\n") : "_None_",
    "",
    `<sub>Submission id ${id}</sub>`,
  ].join("\n");

  const labels = [...c.issueLabels, sub.kind];
  const issue = await github(env, `/repos/${repo}/issues`, "POST", {
    title: `[${sub.kind === "upload" ? "Upload" : "Suggestion"}] ${sub.title}`,
    body,
    labels,
  });

  await env.SUBMISSIONS.delete(`sub:${id}`);
  for (let i = 0; i < sub.files.length; i++) await env.SUBMISSIONS.delete(`file:${id}:${i}`);
  return issue;
}

async function github(env, path, method, body) {
  const base = env.GITHUB_API_BASE || "https://api.github.com";
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "print-suggestions-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${method} ${path} failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

// ---------- Trust: allowlist and confirmed emails ----------

async function isTrusted(env, email) {
  if (await env.SUBMISSIONS.get(`allow:${email}`)) return "allowlist";
  if (await env.SUBMISSIONS.get(`verified:${email}`)) return "verified";
  return null;
}

// ---------- Admin (site owner only) ----------

async function handleAdmin(request, env, url) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.ADMIN_TOKEN || !timingSafeEqual(auth, `Bearer ${env.ADMIN_TOKEN}`)) {
    return json({ error: "Not authorized" }, 401);
  }
  const route = url.pathname.slice("/api/admin/".length);

  if (route === "allowlist" && request.method === "GET") {
    const list = await env.SUBMISSIONS.list({ prefix: "allow:" });
    return json({ emails: list.keys.map((k) => k.name.slice(6)) });
  }
  if (route === "allowlist" && (request.method === "POST" || request.method === "DELETE")) {
    const { email } = await request.json();
    const e = String(email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return json({ error: "Invalid email" }, 400);
    if (request.method === "POST") await env.SUBMISSIONS.put(`allow:${e}`, new Date().toISOString());
    else await env.SUBMISSIONS.delete(`allow:${e}`);
    return json({ ok: true });
  }
  if (route === "pending" && request.method === "GET") {
    const list = await env.SUBMISSIONS.list({ prefix: "sub:" });
    const items = [];
    for (const k of list.keys) {
      const raw = await env.SUBMISSIONS.get(k.name);
      if (!raw) continue;
      const s = JSON.parse(raw);
      items.push({ id: k.name.slice(4), title: s.title, email: s.email, name: s.name, instagram: s.instagram, kind: s.kind, createdAt: s.createdAt, files: s.files.length });
    }
    return json({ pending: items });
  }
  if (route === "approve" && request.method === "POST") {
    // Publish a pending submission without email confirmation, and optionally allowlist the sender.
    const { id, allow } = await request.json();
    const raw = await env.SUBMISSIONS.get(`sub:${id}`);
    if (!raw) return json({ error: "Not found or expired" }, 404);
    const sub = JSON.parse(raw);
    const issue = await publish(env, id, sub, "allowlist");
    if (allow) await env.SUBMISSIONS.put(`allow:${sub.email}`, new Date().toISOString());
    return json({ ok: true, issue: issue.html_url });
  }
  if (route === "reject" && request.method === "POST") {
    const { id } = await request.json();
    const raw = await env.SUBMISSIONS.get(`sub:${id}`);
    if (raw) {
      const sub = JSON.parse(raw);
      for (let i = 0; i < sub.files.length; i++) await env.SUBMISSIONS.delete(`file:${id}:${i}`);
    }
    await env.SUBMISSIONS.delete(`sub:${id}`);
    return json({ ok: true });
  }
  return json({ error: "Unknown admin route" }, 404);
}

// ---------- Email ----------

async function sendConfirmEmail(env, c, sub, link) {
  const biz = c.businessName;
  const accent = /^#[0-9a-f]{3,8}$/i.test(c.accentColor || "") ? c.accentColor : "#6b4fd8";
  const subject = `Confirm your print suggestion for ${biz}`;
  const text = `Hi${sub.name ? " " + sub.name : ""},\n\nThanks for sending "${sub.title}" to ${biz}.\nConfirm it here (the link works for 48 hours):\n\n${link}\n\nIf you didn't submit anything, ignore this email.`;
  const html = `<p>Hi${sub.name ? " " + esc(sub.name) : ""},</p><p>Thanks for sending <b>${esc(sub.title)}</b> to ${esc(biz)}.</p><p><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;background:${accent};color:#fff;border-radius:8px;text-decoration:none">Confirm my submission</a></p><p>The link works for 48 hours. If you didn't submit anything, ignore this email.</p>`;
  const from = c.emailFrom;
  const replyTo = c.emailReplyTo || undefined;

  if (env.EMAIL_MODE === "log") {
    console.log(`[email to ${sub.email}] ${subject}\n${link}`);
    return;
  }
  if (env.RESEND_API_KEY) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [sub.email], subject, text, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
    });
    if (!res.ok) throw new Error(`Resend failed: ${res.status} ${await res.text()}`);
    return;
  }
  if (env.EMAIL) {
    // Cloudflare Email Service binding (send_email)
    await env.EMAIL.send({ to: sub.email, from, subject, text, html, ...(replyTo ? { replyTo } : {}) });
    return;
  }
  throw new Error("No email sender configured (set RESEND_API_KEY or a send_email binding)");
}

// ---------- Helpers ----------

async function verifyTurnstile(env, token, ip) {
  if (!token) return false;
  const body = new FormData();
  body.append("secret", env.TURNSTILE_SECRET);
  body.append("response", token);
  body.append("remoteip", ip);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
    const data = await res.json();
    if (!data.success) console.log("Turnstile rejected:", JSON.stringify(data["error-codes"] || []));
    return !!data.success;
  } catch (err) {
    console.error("Turnstile check failed:", err);
    return false;
  }
}

async function rateLimit(env, key) {
  const hour = Math.floor(Date.now() / 3600000);
  const k = `rl:${key}:${hour}`;
  const n = Number((await env.SUBMISSIONS.get(k)) || 0);
  if (n >= cfg(env).rateLimitPerHour) return false;
  await env.SUBMISSIONS.put(k, String(n + 1), { expirationTtl: 7200 });
  return true;
}

function clean(v, max, multiline = false) {
  let s = String(v || "").replace(/\r/g, "");
  if (!multiline) s = s.replace(/\s+/g, " ");
  return s.trim().slice(0, max);
}

function safeFilename(name) {
  const s = String(name).split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
  return (s || "file").slice(0, 100);
}

function encodePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return Buffer.from(b).toString("base64url");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function kb(n) {
  return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
}

// Neutralise markdown/HTML and @mentions in user text placed in the issue.
function md(s) {
  return String(s).replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;")).replace(/([\\`*_[\]#|])/g, "\\$1").replace(/(^|[\s[(])@/g, "$1@\u200b");
}

function quote(s) {
  return String(s).split("\n").map((l) => "> " + md(l)).join("\n");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function page(env, title, inner, status = 200) {
  const c = cfg(env);
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(c.businessName)}</title><link rel="stylesheet" href="/style.css">${accentStyle(c)}</head><body><main class="card narrow"><h1>${esc(title)}</h1>${inner}</main></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

function accentStyle(c) {
  return /^#[0-9a-f]{3,8}$/i.test(c.accentColor || "") ? `<style>:root{--accent:${c.accentColor}}</style>` : "";
}

// Fill {{placeholders}} in an HTML page from site.config.json.
async function renderTemplate(request, env, path) {
  const c = cfg(env);
  const assetUrl = new URL(path, request.url);
  const res = await env.ASSETS.fetch(new Request(assetUrl, { headers: request.headers }));
  if (!res.ok || !(res.headers.get("Content-Type") || "").includes("text/html")) return res;
  const vals = {
    businessName: c.businessName,
    handle: c.handle || "",
    socialUrl: /^https?:\/\//i.test(c.socialUrl || "") ? c.socialUrl : "#",
    heading: c.heading || "What should I print next?",
    intro: c.intro || "",
    footerNote: c.footerNote || "",
    maxFiles: String(c.maxFiles),
    maxTotalMB: String(c.maxTotalBytes / 1048576),
  };
  let html = await res.text();
  html = html.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vals ? esc(vals[k]) : m));
  html = html.replace("</head>", `${accentStyle(c)}</head>`);
  return new Response(html, { status: res.status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}
