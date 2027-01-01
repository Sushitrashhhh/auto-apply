import type { MasterProfile } from "@prisma/client";
import {
  pickBestViableEmails,
  type ClassifiedEmail,
} from "@/lib/email-filter";
import { verifyEmailDeliverable } from "@/lib/email-verifier";
import { parseMatchScore } from "@/lib/outreach-scoring";
import type {
  ResumeExperience,
  ResumeProject,
  TailoredResumeData,
} from "@/lib/resume-pdf";
import { validateTailoredResume } from "@/lib/resume-validator";
import { hasSearchApiConfigured, searchWebSnippets } from "@/lib/search-api";

const EMAIL_REGEX = /\b[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,12}\b/g;

export interface JobCandidateInput {
  startupId: string;
  companyName: string;
  website: string | null;
  industry: string | null;
  description: string | null;
  jobOpeningId: string | null;
  roleTitle: string;
  roleType: string;
  jobUrl: string | null;
  fundedColdOutreach?: {
    fundingStage?: string | null;
    fundingAmount?: string | null;
    fundingDate?: string | null;
  };
}

export interface TailoredOutput {
  matchScore: number | null;
  matchReasons: string[];
  tailoredResume: TailoredResumeData;
  coverSubject: string;
  coverBody: string;
  referralSubject: string;
  referralBody: string;
}

export interface DeepOutreachTargets {
  firmTarget: { classified: ClassifiedEmail; sourceUrl: string } | null;
  employeeTarget: { classified: ClassifiedEmail; sourceUrl: string } | null;
}

function asProjects(val: unknown): ResumeProject[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      name: String(item.name ?? ""),
      tech: item.tech ? String(item.tech) : undefined,
      link: item.link ? String(item.link) : undefined,
      bullets: Array.isArray(item.bullets)
        ? item.bullets.map((b) => String(b)).filter(Boolean)
        : [],
    }))
    .filter((p) => p.name);
}

function asExperience(val: unknown): ResumeExperience[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      role: String(item.role ?? ""),
      company: String(item.company ?? ""),
      duration: String(item.duration ?? ""),
      bullets: Array.isArray(item.bullets)
        ? item.bullets.map((b) => String(b)).filter(Boolean)
        : [],
    }))
    .filter((e) => e.role || e.company);
}

async function hasDeliverableEmail(email: string): Promise<boolean> {
  const res = await verifyEmailDeliverable(email);
  return res.status !== "invalid";
}

function isCompanyDomainMatch(email: string, companyHost: string): boolean {
  const emailDom = email.split("@", 2)[1]?.toLowerCase() ?? "";
  const cleanHost = companyHost.toLowerCase().replace(/^www\./, "");
  if (!emailDom || !cleanHost) return false;
  if (emailDom === cleanHost || emailDom.endsWith(`.${cleanHost}`) || cleanHost.endsWith(`.${emailDom}`)) {
    return true;
  }
  const emailRoot = emailDom.split(".").slice(-2).join(".");
  const hostRoot = cleanHost.split(".").slice(-2).join(".");
  return emailRoot === hostRoot;
}

function decodeCfEmails(html: string): string[] {
  const decoded: string[] = [];
  const re = /data-cfemail=["']([0-9a-fA-F]{6,})["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const hex = m[1];
    if (hex.length % 2 !== 0) continue;
    const key = parseInt(hex.slice(0, 2), 16);
    if (Number.isNaN(key)) continue;
    let out = "";
    for (let i = 2; i < hex.length; i += 2) {
      const b = parseInt(hex.slice(i, i + 2), 16);
      if (Number.isNaN(b)) {
        out = "";
        break;
      }
      out += String.fromCharCode(b ^ key);
    }
    if (out.includes("@")) decoded.push(out.toLowerCase());
  }
  return decoded;
}

function normalizeObfuscatedEmails(html: string): string {
  return html
    .replace(/\\u0040|\\x40|%40|&#64;|&#x40;/gi, "@")
    .replace(/&#46;|&#x2e;|%2e/gi, ".")
    .replace(/\s*(?:\[at\]|\(at\))\s*/gi, "@")
    .replace(/\s*(?:\[dot\]|\(dot\))\s*/gi, ".");
}

function stripNoiseFromHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

function recordFoundEmail(
  rawFound: Map<string, string>,
  mailtoFound: Set<string>,
  rawEmail: string,
  sourceUrl: string,
  fromMailto: boolean
) {
  const low = rawEmail.toLowerCase().trim();
  if (!low || !low.includes("@")) return;
  if (fromMailto) {
    mailtoFound.add(low);
    // Prefer an explicit mailto:/cfemail source URL over an earlier raw-text match
    rawFound.set(low, sourceUrl);
    return;
  }
  if (!rawFound.has(low)) rawFound.set(low, sourceUrl);
}

function extractEmailsFromPage(
  page: { finalUrl: string; html: string },
  rawFound: Map<string, string>,
  mailtoFound: Set<string>
) {
  const mailtoRe = /href=["']mailto:([^"'?#\s>]+)/gi;
  let mm: RegExpExecArray | null;
  while ((mm = mailtoRe.exec(page.html)) !== null) {
    const cleaned = decodeURIComponent(mm[1] ?? "").trim();
    const matches = cleaned.match(EMAIL_REGEX) ?? [];
    for (const em of matches) {
      recordFoundEmail(rawFound, mailtoFound, em, page.finalUrl, true);
    }
  }
  for (const em of decodeCfEmails(page.html)) {
    recordFoundEmail(rawFound, mailtoFound, em, page.finalUrl, true);
  }
  const visibleHtml = stripNoiseFromHtml(page.html);
  const matches = visibleHtml.match(EMAIL_REGEX) ?? [];
  for (const em of matches) {
    recordFoundEmail(rawFound, mailtoFound, em, page.finalUrl, false);
  }
}

async function fetchHtmlPage(url: string): Promise<{ finalUrl: string; html: string } | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ctype.includes("text/html")) return null;
    const rawHtml = await res.text();
    return {
      finalUrl: res.url || url,
      html: normalizeObfuscatedEmails(rawHtml),
    };
  } catch {
    return null;
  }
}

async function fetchGithubOrgEmployeeEmails(
  orgSlug: string,
  companyHost: string,
  rawFound: Map<string, string>
): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const reposRes = await fetch(
      `https://api.github.com/orgs/${encodeURIComponent(orgSlug)}/repos?sort=updated&per_page=3`,
      { signal: controller.signal, headers: { "User-Agent": "ncr-startup-scout" } }
    );
    clearTimeout(timer);
    if (!reposRes.ok) return;
    const repos = (await reposRes.json()) as Array<{ name?: string }>;
    for (const repo of repos.slice(0, 2)) {
      if (!repo?.name) continue;
      try {
        const cCtrl = new AbortController();
        const cTimer = setTimeout(() => cCtrl.abort(), 3000);
        const commitsRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(orgSlug)}/${encodeURIComponent(repo.name)}/commits?per_page=10`,
          { signal: cCtrl.signal, headers: { "User-Agent": "ncr-startup-scout" } }
        );
        clearTimeout(cTimer);
        if (!commitsRes.ok) continue;
        const commits = (await commitsRes.json()) as Array<{
          commit?: { author?: { email?: string } };
          html_url?: string;
        }>;
        for (const cm of commits) {
          const em = (cm.commit?.author?.email ?? "").toLowerCase().trim();
          if (em && isCompanyDomainMatch(em, companyHost) && !rawFound.has(em)) {
            rawFound.set(em, cm.html_url ?? `https://github.com/${orgSlug}`);
          }
        }
      } catch {
        continue;
      }
    }
  } catch {
    // ignore GitHub API failures
  }
}

/**
 * Deeply crawls a startup's public pages (/careers, /team, /about, /engineering, /leadership, etc.),
 * internal links, and linked public GitHub org commits to find BOTH:
 * 1) A firm hiring/careers email (`firmTarget`)
 * 2) A specific company employee/engineer/founder email (`employeeTarget`) for a referral ask.
 */
export async function discoverDeepOutreachTargets(
  website: string | null,
  careersUrl?: string | null,
  companyName?: string | null
): Promise<DeepOutreachTargets> {
  if (!website) return { firmTarget: null, employeeTarget: null };
  let root: string;
  let host: string;
  try {
    const normalized = website.startsWith("http") ? website : `https://${website}`;
    const parsed = new URL(normalized);
    root = `${parsed.protocol}//${parsed.host}`;
    host = parsed.hostname;
  } catch {
    return { firmTarget: null, employeeTarget: null };
  }

  const seedPaths = [
    "",
    "/careers",
    "/career",
    "/jobs",
    "/join-us",
    "/join",
    "/work-with-us",
    "/hiring",
    "/open-positions",
    "/contact",
    "/contact-us",
    "/team",
    "/about",
    "/about-us",
    "/people",
    "/engineering",
  ];
  const rawFound = new Map<string, string>();
  const mailtoFound = new Set<string>();
  const extraUrls = new Set<string>();
  if (careersUrl) {
    try {
      const parsedCareers = new URL(careersUrl);
      if (parsedCareers.hostname === host || parsedCareers.hostname.endsWith(`.${host}`)) {
        extraUrls.add(parsedCareers.href);
      }
    } catch {
      // ignore invalid careersUrl
    }
  }
  let githubOrg: string | null = null;

  // Fetch seed pages in batches of 5 for speed
  for (let i = 0; i < seedPaths.length; i += 5) {
    const batch = seedPaths.slice(i, i + 5);
    const pages = await Promise.all(batch.map((p) => fetchHtmlPage(`${root}${p}`)));
    for (const page of pages) {
      if (!page) continue;
      extractEmailsFromPage(page, rawFound, mailtoFound);
      if (!githubOrg) {
        const ghMatch = page.html.match(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_-]+)/i);
        if (ghMatch?.[1] && !["orgs", "topics", "features", "marketplace"].includes(ghMatch[1].toLowerCase())) {
          githubOrg = ghMatch[1];
        }
      }
      // Collect internal team/people/leadership/founder/blog links from homepage & about
      const hrefRegex = /href=["']([^"']+)["']/gi;
      let m: RegExpExecArray | null;
      while ((m = hrefRegex.exec(page.html)) !== null) {
        const href = m[1];
        if (!/(team|people|leadership|founder|about|career|engineering)/i.test(href)) continue;
        try {
          const resolved = new URL(href, root);
          if (resolved.hostname === host && extraUrls.size < 4) {
            extraUrls.add(resolved.href);
          }
        } catch {
          continue;
        }
      }
    }
  }

  // Follow up to 4 internal team/leadership links + linked GitHub org in parallel
  const extraTasks: Array<Promise<unknown>> = Array.from(extraUrls)
    .slice(0, 4)
    .map(async (u) => {
      const page = await fetchHtmlPage(u);
      if (!page) return;
      extractEmailsFromPage(page, rawFound, mailtoFound);
    });

  if (githubOrg) {
    extraTasks.push(fetchGithubOrgEmployeeEmails(githubOrg, host, rawFound));
  }
  await Promise.all(extraTasks);

  const resolveTargetsFromFound = async () => {
    const viable = pickBestViableEmails(Array.from(rawFound.keys()))
      .filter((v) => isCompanyDomainMatch(v.email, host))
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          Number(mailtoFound.has(b.email)) - Number(mailtoFound.has(a.email)) ||
          a.email.localeCompare(b.email)
      );
    let fTarget: DeepOutreachTargets["firmTarget"] = null;
    let eTarget: DeepOutreachTargets["employeeTarget"] = null;
    for (const candidate of viable) {
      if (!(await hasDeliverableEmail(candidate.email))) continue;
      const src = rawFound.get(candidate.email) ?? root;
      if (!fTarget && (candidate.category === "hiring_hr" || candidate.category === "general_startup")) {
        fTarget = { classified: candidate, sourceUrl: src };
        continue;
      }
      if (!eTarget && candidate.category === "founder_named") {
        eTarget = { classified: candidate, sourceUrl: src };
        continue;
      }
      if (fTarget && eTarget) break;
    }
    return { firmTarget: fTarget, employeeTarget: eTarget };
  };

  let result = await resolveTargetsFromFound();
  if (result.firmTarget?.classified.category !== "hiring_hr") {
    // Check www. fallback + common HR/careers subdomains directly (no CAPTCHA-gated search engines)
    const rootDomain = host.toLowerCase().replace(/^www\./, "");
    const subdomainUrls = [
      ...(host.toLowerCase().startsWith("www.") ? [] : [`https://www.${rootDomain}/`, `https://www.${rootDomain}/careers`]),
      `https://careers.${rootDomain}/`,
      `https://jobs.${rootDomain}/`,
      `https://hr.${rootDomain}/`,
      `https://talent.${rootDomain}/`,
    ];
    const subPages = await Promise.all(subdomainUrls.map((u) => fetchHtmlPage(u)));
    let added = false;
    for (const page of subPages) {
      if (!page) continue;
      const before = rawFound.size;
      extractEmailsFromPage(page, rawFound, mailtoFound);
      if (rawFound.size > before) added = true;
    }
    if (added) {
      result = await resolveTargetsFromFound();
    }
  }
  if (result.firmTarget?.classified.category !== "hiring_hr" && hasSearchApiConfigured() && companyName?.trim()) {
    const rootDomain = host.toLowerCase().replace(/^www\./, "");
    const cleanName = companyName.replace(/\b(private|limited|pvt|ltd|llp|inc)\b\.?/gi, "").trim();
    const queries = [
      `"${cleanName}" ("careers@" OR "hr@" OR "hiring@" OR "jobs@" OR "talent@" OR "recruitment@") "@${rootDomain}"`,
      `"${cleanName}" ("careers@" OR "hr@" OR "hiring@" OR "jobs@" OR "talent@") email`,
    ];
    let added = false;
    for (const q of queries) {
      const snippets = await searchWebSnippets(q, 6);
      for (const item of snippets) {
        if (/scribd\.com|slideshare\.net|pdfcoffee\.|dokumen\.pub|coursehero\.com|studocu\.com/i.test(item.url || "")) {
          continue;
        }
        const blob = normalizeObfuscatedEmails(`${item.title} ${item.snippet}`);
        const matches = blob.match(EMAIL_REGEX) ?? [];
        for (const em of matches) {
          const low = em.toLowerCase();
          if (!rawFound.has(low) && isCompanyDomainMatch(low, host)) {
            rawFound.set(low, item.url || root);
            added = true;
          }
        }
      }
      if (added) break;
    }
    if (added) {
      result = await resolveTargetsFromFound();
    }
  }
  const { firmTarget, employeeTarget } = result;

  return { firmTarget, employeeTarget };
}

/**
 * Legacy helper returning the single best viable email (prefers firm hiring, else employee).
 */
export async function discoverViableEmailForWebsite(
  website: string | null
): Promise<{ best: ClassifiedEmail; sourceUrl: string } | null> {
  const { firmTarget, employeeTarget } = await discoverDeepOutreachTargets(website);
  const picked = firmTarget ?? employeeTarget;
  if (!picked) return null;
  return { best: picked.classified, sourceUrl: picked.sourceUrl };
}

export function extractEmployeeGreetingName(email: string): string {
  const local = email.split("@", 1)[0] ?? "";
  if (["founders", "founder", "ceo", "cto", "coo", "engineering", "eng", "tech", "dev"].includes(local)) {
    return "";
  }
  const firstPart = local.split(/[._-]/)[0] ?? "";
  if (firstPart.length >= 2 && /^[a-z]+$/i.test(firstPart)) {
    return firstPart.charAt(0).toUpperCase() + firstPart.slice(1).toLowerCase();
  }
  return "";
}

async function fetchJobSnippet(jobUrl: string | null): Promise<string> {
  if (!jobUrl) return "";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(jobUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      },
    });
    clearTimeout(timer);
    if (!res.ok) return "";
    const html = await res.text();
    const parts: string[] = [];

    // Prefer structured JobPosting JSON-LD description when present (LinkedIn, Wellfound, Unstop, etc.)
    const ldMatches = html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
    for (const m of ldMatches) {
      try {
        const parsed = JSON.parse(m[1].trim()) as Record<string, unknown> | Array<Record<string, unknown>>;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          const desc = typeof item?.description === "string" ? item.description : "";
          const skills = typeof item?.skills === "string" ? item.skills : "";
          if (desc) parts.push(desc);
          if (skills) parts.push(`Required skills: ${skills}`);
        }
      } catch {
        // ignore malformed ld+json blocks
      }
    }

    const metaDesc = html.match(
      /<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']{40,})["']/i
    )?.[1];
    if (metaDesc) parts.push(metaDesc);

    const bodyText = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ");
    parts.push(bodyText);

    return parts
      .join(" ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 3500);
  } catch {
    return "";
  }
}

function orderBulletsByJd(bullets: string[], jdWords: Set<string>): string[] {
  if (bullets.length <= 1 || jdWords.size === 0) return bullets;
  return [...bullets]
    .map((b, idx) => {
      const words = b.toLowerCase().match(/[a-z0-9+#.]{2,}/g) ?? [];
      let overlap = 0;
      for (const w of words) {
        if (jdWords.has(w)) overlap += 1;
      }
      return { b, overlap, idx };
    })
    .sort((a, b) => b.overlap - a.overlap || a.idx - b.idx)
    .map((x) => x.b);
}

function deterministicTailor(
  profile: MasterProfile,
  job: JobCandidateInput,
  jdText: string,
  employeeEmail?: string | null
): TailoredOutput {
  const projects = asProjects(profile.projectsJson);
  const experience = asExperience(profile.experienceJson);
  const jdBlob = `${job.roleTitle} ${job.roleType} ${job.industry ?? ""} ${job.description ?? ""} ${jdText}`.toLowerCase();

  const skillScores = profile.skills.map((skill) => {
    const low = skill.toLowerCase();
    const hit =
      low.length <= 2
        ? new RegExp(`\\b${low.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(jdBlob)
        : jdBlob.includes(low);
    return { skill, hit };
  });
  const matchedSkills = skillScores.filter((s) => s.hit).map((s) => s.skill);
  const orderedSkills = [
    ...matchedSkills,
    ...skillScores.filter((s) => !s.hit).map((s) => s.skill),
  ];

  const jdWords = new Set(
    (jdBlob.match(/[a-z0-9+#.]{2,}/g) ?? []).filter((w) => w.length >= 2)
  );
  const scoredProjects = projects
    .map((proj) => {
      const pBlob = `${proj.name} ${proj.tech ?? ""} ${proj.bullets.join(" ")}`.toLowerCase();
      let hits = 0;
      for (const s of matchedSkills) {
        if (pBlob.includes(s.toLowerCase())) hits += 2;
      }
      if (job.roleType === "backend" && /api|backend|fastapi|node|python|postgres|sql|docker|cache|rate limiter/.test(pBlob)) hits += 3;
      if ((job.roleType === "ai_ml" || /\b(ai|ml|data|analytics|llm|genai|nlp|agent|rag|evaluation)\b/i.test(jdBlob)) && /ai|llm|ml|rag|agent|python|vector|gemini|token|semantic|embedding|compression|routing|eval|pypi/.test(pBlob)) hits += 3;
      if (/\b(token|compression|memory|context|nlp|embedding|semantic|vector|cosine|pypi|open[- ]source|mlops|llmops|optimization|latency|python)\b/i.test(jdBlob) && /compression|token|semantic|pypi|tiktoken|sentencetransformers|networkx/.test(pBlob)) hits += 5;
      if (/\b(rag|retrieval|document|pdf|search|citation|legal|compliance|offline|fuzzy)\b/i.test(jdBlob) && /rag|pdf|citation|pymupdf|rapidfuzz|compliance/.test(pBlob)) hits += 5;
      if (/\b(eval|evaluation|benchmark|router|routing|prompt|reliability|guardrail|cost|token|fireworks)\b/i.test(jdBlob) && /router|routing|eval|prompt|max_tokens|token/.test(pBlob)) hits += 5;
      if (/\b(fullstack|full[- ]stack|frontend|react|next\.?js|typescript|sse|stream|sandbox|docker|node|web|agent)\b/i.test(jdBlob) && /react|sse|sandbox|docker|e2b|control plane|harness/.test(pBlob)) hits += 4;
      if (job.roleType === "fullstack" && /react|next|full|typescript|node|postgres|docker/.test(pBlob)) hits += 2;
      return {
        proj: { ...proj, bullets: orderBulletsByJd(proj.bullets, jdWords) },
        hits,
      };
    })
    .sort((a, b) => b.hits - a.hits);

  const selectedProjects = scoredProjects.slice(0, 3).map((x) => x.proj);
  const tailoredExperience = experience.map((exp) => ({
    ...exp,
    bullets: orderBulletsByJd(exp.bullets, jdWords),
  }));
  const topProj = selectedProjects[0];

  let score = 55;
  score += Math.min(matchedSkills.length * 8, 30);
  if (scoredProjects[0] && scoredProjects[0].hits > 0) score += 8;
  if (/intern|fresher|junior|0-1|0-2|entry/i.test(job.roleTitle) || job.roleType === "internship" || job.roleType === "fresher") {
    score += 10;
  }
  if (job.fundedColdOutreach) {
    score = Math.max(score, 78);
  }
  // Ensure verified software/AI/DevOps/QA engineering roles don't fall below threshold when ATS blocks JD text
  if (
    matchedSkills.length === 0 &&
    /\b(software|sde|swe|developer|backend|frontend|full\s*stack|fullstack|ai|ml|data|devops|cloud|qa|test|sdet|python|node|react|java|golang|mobile)\b/i.test(
      job.roleTitle
    )
  ) {
    score += 8;
  }
  score = Math.min(score, 96);

  const reasons: string[] = [];
  if (matchedSkills.length > 0) reasons.push(`Skill overlap: ${matchedSkills.slice(0, 5).join(", ")}`);
  if (topProj) reasons.push(`Relevant project: ${topProj.name}`);
  if (job.fundedColdOutreach) {
    reasons.push("funded_cold_outreach");
  } else if (/intern|fresher/i.test(job.roleTitle) || job.roleType === "internship") {
    reasons.push("Matches intern/fresher target level");
  }

  const topStackStr = (matchedSkills.length > 0 ? matchedSkills : orderedSkills).slice(0, 4).join(", ");
  const tailoredSummary =
    profile.summary?.trim() ||
    `B.Tech CSE developer skilled in ${topStackStr || "backend, AI, and full-stack engineering"}, applying for ${job.roleTitle} at ${job.companyName}.`;

  const firstName = profile.fullName.trim().split(/\s+/)[0] || profile.fullName;
  const rawBullet = (topProj?.bullets[0] ?? "").trim().replace(/\.+$/, "");
  const cleanBullet = rawBullet
    ? rawBullet.charAt(0).toLowerCase() + rawBullet.slice(1)
    : "";
  const hasPastVerb = /^(built|engineered|developed|designed|implemented|created|shipped|automated|reduced|cut|trained|deployed)\b/i.test(cleanBullet);
  const projectSentence = topProj
    ? hasPastVerb
      ? `Most recently, I worked on ${topProj.name}${topProj.tech ? ` (${topProj.tech.split(",").slice(0, 3).map((t) => t.trim()).join(", ")})` : ""}. In that project, I ${cleanBullet}.`
      : `Most recently, I worked on ${topProj.name}: ${rawBullet}.`
    : `I have built projects using ${topStackStr || "Python, TypeScript, and PostgreSQL"}.`;

  // Deterministic lightweight variation per company so fallback emails don't look copy-pasted
  const hash = Array.from(job.companyName).reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const greetings = [`Hi ${job.companyName} team,`, `Hello ${job.companyName} team,`, `Hi there,`];
  const openers = [
    `I saw the ${job.roleTitle} opening at ${job.companyName} and wanted to apply.`,
    `Applying for the ${job.roleTitle} role at ${job.companyName}.`,
    `Writing regarding the ${job.roleTitle} position at ${job.companyName}.`,
  ];
  const closers = [
    `I've attached my resume.`,
    `Resume is attached.`,
    `Attached my resume for review.`,
  ];
  const linkLine = [profile.github, profile.portfolio].filter(Boolean).join(" and ");

  const fundingBits = job.fundedColdOutreach
    ? [job.fundedColdOutreach.fundingStage, job.fundedColdOutreach.fundingAmount]
        .filter(Boolean)
        .join(" ")
    : "";
  const coverSubject = job.fundedColdOutreach
    ? `Engineering intern inquiry - ${profile.fullName}`
    : `${job.roleTitle} - ${profile.fullName}`;
  const coverBody = job.fundedColdOutreach
    ? [
        greetings[hash % greetings.length],
        ``,
        `Saw news about ${job.companyName}${fundingBits ? ` (${fundingBits})` : ""} and wanted to ask if you're looking for an engineering intern. ${projectSentence}`,
        ``,
        `I can join right away and work across ${topStackStr || "Python, FastAPI, and TypeScript"}. ${closers[hash % closers.length]}${linkLine ? ` More of my work is at ${linkLine}.` : ""}`,
        ``,
        `Best,`,
        `${firstName}`,
        profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
      ].join("\n")
    : [
        greetings[hash % greetings.length],
        ``,
        `${openers[hash % openers.length]} ${projectSentence}`,
        ``,
        `${closers[hash % closers.length]}${linkLine ? ` You can also see my code and projects at ${linkLine}.` : ""} Happy to chat or take a short technical task if helpful.`,
        ``,
        `Best,`,
        `${firstName}`,
        profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
      ].join("\n");

  const empName = employeeEmail ? extractEmployeeGreetingName(employeeEmail) : "";
  const referralSubject = `Question about ${job.roleTitle} at ${job.companyName}`;
  const referralBody = [
    empName ? `Hi ${empName},` : `Hi,`,
    ``,
    `I'm applying for the ${job.roleTitle} role at ${job.companyName}. ${projectSentence}`,
    ``,
    `If you think it's a reasonable fit, would you be open to referring me or pointing me to whoever owns hiring for this? ${closers[hash % closers.length]}${linkLine ? ` (${linkLine})` : ""}`,
    ``,
    `Thanks,`,
    `${firstName}`,
    profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
  ].join("\n");

  return {
    matchScore: score,
    matchReasons: reasons,
    tailoredResume: {
      targetTitle: job.roleTitle,
      summary: tailoredSummary,
      skills: orderedSkills,
      projects: selectedProjects,
      experience: tailoredExperience,
    },
    coverSubject,
    coverBody,
    referralSubject,
    referralBody,
  };
}

async function callLlmTailor(
  profile: MasterProfile,
  job: JobCandidateInput,
  jdText: string,
  employeeEmail?: string | null
): Promise<TailoredOutput | null> {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (!geminiKey && !openaiKey) return null;

  const projects = asProjects(profile.projectsJson);
  const experience = asExperience(profile.experienceJson);
  const empName = employeeEmail ? extractEmployeeGreetingName(employeeEmail) : "";

  const systemPrompt = [
    "You are an expert technical career assistant.",
    "Given a candidate's MASTER PROFILE and a target JOB DESCRIPTION, output valid JSON only.",
    "STRICT TRUTHFULNESS RULES:",
    "1. NEVER invent employers, degrees, metrics, or skills not present in MASTER PROFILE.",
    "2. Only reorder skills from MASTER PROFILE so JD-matching ones come first.",
    "3. Keep ALL experience entries from MASTER PROFILE with exact company, role, duration, and location (NEVER omit or alter dates); you may reorder bullets inside an experience entry so the most JD-relevant bullet comes first.",
    "4. Pick the 3 MOST relevant projects from MASTER PROFILE for THIS specific JD (MASTER PROFILE may have 4+ projects; do NOT blindly drop a strong match — e.g. include CompactPy for LLM/ML/NLP/Python/token-optimization/open-source roles, AI Coding Agent Harness for full-stack/React/Docker/agent/SSE roles, Hybrid Token-Efficient Routing Agent for backend/eval/routing/cost-optimization/AI roles, and IP-SAKTI Sahayak for RAG/search/document-AI/compliance/Python roles). Order the 3 selected projects and their bullets most-relevant first. Keep every fact, metric, and project link exact (never invent URLs).",
    "5. Write BOTH emails so they sound like a real CS student emailing a busy engineer/recruiter (NOT AI-generated):",
    "   - Keep each email to 3-4 short, plain sentences (60-90 words total), no fluff, no bullet lists, no em-dashes (use normal hyphens or commas).",
    "   - Subject format: '<Role Title> - <Candidate Full Name>' (no 'Application:' spam prefix, no em-dash).",
    "   - BANNED phrases: 'I hope this email finds you well', 'Hope you are doing well', 'I noticed you are hiring', 'wanted to reach out directly', 'tailored', '1-page', 'automated outreach', 'passionate', 'thrilled', 'excited to', 'leverage', 'delve', 'robust', 'seamlessly', 'spearheaded', 'synergy', 'dynamic', 'cutting-edge', 'impactful', 'Thanks a ton', 'aligns well'.",
    "   - Mention 1 specific relevant project or experience concretely (never fabricate facts), say simply 'Resume is attached.' or 'I've attached my resume.', include portfolio/GitHub naturally, and sign off with 'Best,' + first name + email/phone.",
    "   - coverSubject & coverBody: direct email to the company hiring team (or if targetJob.fundedColdOutreach is present, a brief founder/CTO note mentioning their round and offering to help immediately).",
    "   - referralSubject & referralBody: short, polite referral ask to an engineer/founder on the team.",
    "JSON schema:",
    "{",
    '  "matchScore": number (0-100),',
    '  "matchReasons": string[],',
    '  "tailoredResume": {',
    '    "targetTitle": string,',
    '    "summary": string,',
    '    "skills": string[],',
    '    "projects": [{ "name": string, "tech": string, "bullets": string[] }],',
    '    "experience": [{ "role": string, "company": string, "duration": string, "location": string, "bullets": string[] }]',
    "  },",
    '  "coverSubject": string,',
    '  "coverBody": string,',
    '  "referralSubject": string,',
    '  "referralBody": string',
    "}",
  ].join("\n");

  const userPrompt = JSON.stringify({
    masterProfile: {
      fullName: profile.fullName,
      email: profile.email,
      phone: profile.phone,
      location: profile.location,
      github: profile.github,
      linkedin: profile.linkedin,
      portfolio: profile.portfolio,
      education: profile.education,
      summary: profile.summary,
      skills: profile.skills,
      projects,
      experience,
    },
    targetJob: {
      companyName: job.companyName,
      roleTitle: job.roleTitle,
      roleType: job.roleType,
      industry: job.industry,
      companyDescription: job.description,
      jdSnippet: jdText,
      employeeGreetingName: empName || null,
      fundedColdOutreach: job.fundedColdOutreach ?? null,
      proofOfWorkUrl: process.env.PROOF_OF_WORK_URL?.trim() || null,
    },
  });

  try {
    let rawJsonText = "";
    if (geminiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const payload = JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.25 },
      });
      for (let attempt = 1; attempt <= 3; attempt++) {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
        });
        if (resp.ok) {
          const data = await resp.json();
          rawJsonText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
          break;
        }
        const retryable = resp.status === 429 || resp.status >= 500;
        console.warn(
          `Gemini tailor attempt ${attempt}/3 failed (${resp.status}) for ${job.companyName} - ${job.roleTitle}`
        );
        if (!retryable || attempt === 3) break;
        await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 4500));
      }
    } else if (openaiKey) {
      const resp = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          response_format: { type: "json_object" },
          temperature: 0.25,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        rawJsonText = data?.choices?.[0]?.message?.content ?? "";
      }
    }

    if (!rawJsonText) return null;
    const cleanedJson = rawJsonText
      .replace(/^\s*```(?:json)?\s*/i, "")
      .replace(/\s*```\s*$/i, "")
      .trim();
    const parsed = JSON.parse(cleanedJson) as TailoredOutput;
    if (!parsed?.tailoredResume || !parsed.coverBody) return null;

    const allowedSkills = new Map(profile.skills.map((s) => [s.toLowerCase(), s]));
    const verifiedSkills = (parsed.tailoredResume.skills ?? [])
      .map((s) => allowedSkills.get(String(s).toLowerCase()))
      .filter((s): s is string => Boolean(s));

    const fallback = deterministicTailor(profile, job, jdText, employeeEmail);
    const parsedProj = asProjects(parsed.tailoredResume.projects);
    const projectByName = new Map(projects.map((p) => [p.name.toLowerCase(), p]));
    const mergedProjects: ResumeProject[] = [];
    const seenProjNames = new Set<string>();
    for (const p of [...parsedProj, ...projects]) {
      const key = p.name.toLowerCase();
      if (seenProjNames.has(key)) continue;
      seenProjNames.add(key);
      const orig = projectByName.get(key);
      mergedProjects.push({
        ...p,
        link: orig?.link,
        tech: orig?.tech ?? p.tech,
        bullets: p.bullets.length > 0 ? p.bullets : (orig?.bullets ?? []),
      });
      if (mergedProjects.length >= 3) break;
    }
    const parsedExp = asExperience(parsed.tailoredResume.experience);
    const parsedScore = parseMatchScore(parsed.matchScore);
    const baseReasons = Array.isArray(parsed.matchReasons)
      ? parsed.matchReasons.slice(0, 4)
      : [];
    if (parsedScore === null) {
      console.warn(
        `LLM returned invalid/missing matchScore (${String(parsed.matchScore)}) for ${job.companyName} - ${job.roleTitle}; flagging for manual review.`
      );
    }

    const validation = validateTailoredResume(profile, {
      targetTitle: parsed.tailoredResume.targetTitle || job.roleTitle,
      summary: parsed.tailoredResume.summary || profile.summary || "",
      skills: verifiedSkills.length > 0 ? verifiedSkills : profile.skills,
      projects: mergedProjects.length > 0 ? mergedProjects : projects.slice(0, 3),
      experience: parsedExp.length > 0 ? parsedExp : experience,
    });
    if (!validation.valid) {
      console.warn(
        `Resume validation reverted flagged claim(s) for ${job.companyName} - ${job.roleTitle}: ${validation.issues.join(" | ")}`
      );
    }

    const reasons = [...baseReasons];
    if (parsedScore === null && !reasons.includes("invalid_llm_match_score")) {
      reasons.push("invalid_llm_match_score");
    }
    if (!validation.valid && !reasons.includes("resume_validation_fallback")) {
      reasons.push("resume_validation_fallback");
    }

    const normalizeBody = (body: string) =>
      body
        .replace(/^(Hi[^,\n]{0,50},|Hello[^,\n]{0,50},)\s+(?!\n)/i, "$1\n\n")
        .replace(/\s+(Best,|Thanks,|Regards,)\s*/i, "\n\n$1\n")
        .replace(
          /(\n(?:Best,|Thanks,|Regards,)\n[^\n]+?)\s+([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/i,
          "$1\n$2"
        )
        .trim();

    return {
      matchScore: parsedScore,
      matchReasons: reasons.slice(0, 4),
      tailoredResume: validation.sanitized,
      coverSubject: (parsed.coverSubject || fallback.coverSubject).replace(/\s*[—–]\s*/g, " - "),
      coverBody: normalizeBody(parsed.coverBody),
      referralSubject: (parsed.referralSubject || fallback.referralSubject).replace(/\s*[—–]\s*/g, " - "),
      referralBody: normalizeBody(parsed.referralBody || fallback.referralBody),
    };
  } catch (err) {
    console.warn(
      `LLM tailor error for ${job.companyName} - ${job.roleTitle}:`,
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

export async function scoreAndTailorJob(
  profile: MasterProfile,
  job: JobCandidateInput,
  employeeEmail?: string | null
): Promise<TailoredOutput> {
  const jdText = await fetchJobSnippet(job.jobUrl);
  const llmRes = await callLlmTailor(profile, job, jdText, employeeEmail);
  if (llmRes) return llmRes;
  return deterministicTailor(profile, job, jdText, employeeEmail);
}
