import type {
  ProfileHeader,
  ResumeExperience,
  ResumeProject,
  TailoredResumeData,
} from "@/lib/resume-pdf";

export interface ResumeValidationResult {
  valid: boolean;
  issues: string[];
  sanitized: TailoredResumeData;
}

const DEGREE_RE = /\b(b\.?tech|m\.?tech|b\.?e\.?|m\.?e\.?|b\.?sc|m\.?sc|bca|mca|mba|ph\.?d)\b/gi;
const METRIC_RE = /\b\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|ms\b|x\b|\+|\/[1-9]\d*))?/gi;

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeMetric(raw: string): string {
  return raw.toLowerCase().replace(/,/g, "").replace(/\s+/g, "");
}

function extractSignificantMetrics(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(METRIC_RE)) {
    const token = normalizeMetric(match[0]);
    const numericPart = token.replace(/[%msx+/]/g, "");
    // Check percentages, decimals, ratios, multipliers, durations, and multi-digit counts
    const isSignificant =
      /[%/.x+]|ms$/.test(token) || numericPart.length >= 2;
    if (isSignificant) {
      found.push(token);
    }
  }
  return found;
}

function coerceExperience(val: unknown): ResumeExperience[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      role: String(item.role ?? ""),
      company: String(item.company ?? ""),
      duration: String(item.duration ?? ""),
      location: item.location ? String(item.location) : undefined,
      bullets: Array.isArray(item.bullets)
        ? item.bullets.map((b) => String(b)).filter(Boolean)
        : [],
    }))
    .filter((e) => e.role || e.company);
}

function coerceProjects(val: unknown): ResumeProject[] {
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

function buildSourceCorpus(
  profile: ProfileHeader & { skills?: string[]; summary?: string | null }
): string {
  const exp = coerceExperience(profile.experienceJson);
  const projs = coerceProjects(profile.projectsJson);
  return [
    profile.fullName,
    profile.location,
    profile.education ?? "",
    profile.summary ?? "",
    profile.rawResumeText ?? "",
    ...(profile.skills ?? []),
    ...exp.flatMap((e) => [e.role, e.company, e.duration, ...e.bullets]),
    ...projs.flatMap((p) => [p.name, p.tech ?? "", p.link ?? "", ...p.bullets]),
  ].join("\n");
}

function findUnverifiedMetrics(text: string, sourceMetrics: Set<string>, sourceNormalized: string): string[] {
  const bad: string[] = [];
  for (const metric of extractSignificantMetrics(text)) {
    const baseNum = metric.replace(/[%msx+/]/g, "");
    if (!sourceMetrics.has(metric) && !sourceNormalized.includes(baseNum)) {
      bad.push(metric);
    }
  }
  return [...new Set(bad)];
}

/**
 * Validates a tailored resume against the candidate's MasterProfile to prevent
 * fabricated skills, employers, dates, degrees, projects, or metrics.
 * Never mutates the source MasterProfile; reverts only flagged sections.
 */
export function validateTailoredResume(
  profile: ProfileHeader & { skills: string[]; summary?: string | null },
  tailored: TailoredResumeData
): ResumeValidationResult {
  const issues: string[] = [];
  const sourceCorpus = buildSourceCorpus(profile);
  const sourceNormalized = sourceCorpus.toLowerCase().replace(/,/g, "");
  const sourceMetrics = new Set(extractSignificantMetrics(sourceCorpus));

  // 1. Validate skills strictly against MasterProfile.skills
  const allowedSkills = new Map(profile.skills.map((s) => [normalizeText(s), s]));
  const verifiedSkills: string[] = [];
  const seenSkills = new Set<string>();
  for (const skill of tailored.skills ?? []) {
    const key = normalizeText(skill);
    const canonical = allowedSkills.get(key);
    if (!canonical) {
      if (skill?.trim()) issues.push(`removed_unlisted_skill:${skill.trim()}`);
      continue;
    }
    if (!seenSkills.has(key)) {
      seenSkills.add(key);
      verifiedSkills.push(canonical);
    }
  }
  const finalSkills = verifiedSkills.length > 0 ? verifiedSkills : [...profile.skills];

  // 2. Validate summary against unverified metrics & unverified degree mentions
  const rawSummary = tailored.summary ?? "";
  let finalSummary = rawSummary;
  const summaryBadMetrics = findUnverifiedMetrics(rawSummary, sourceMetrics, sourceNormalized);
  if (summaryBadMetrics.length > 0) {
    issues.push(`reverted_summary_metric:${summaryBadMetrics.join(",")}`);
    finalSummary = profile.summary ?? "";
  }
  const sourceDegrees = new Set(
    (sourceCorpus.match(DEGREE_RE) ?? []).map((d) => d.toLowerCase().replace(/\./g, ""))
  );
  const summaryBadDegrees = (rawSummary.match(DEGREE_RE) ?? []).filter(
    (d) => !sourceDegrees.has(d.toLowerCase().replace(/\./g, ""))
  );
  if (summaryBadDegrees.length > 0) {
    issues.push(`reverted_summary_degree:${summaryBadDegrees.join(",")}`);
    finalSummary = profile.summary ?? "";
  }

  // 3. Validate experience companies, roles, dates, and bullet metrics
  const sourceExp = coerceExperience(profile.experienceJson);
  const sourceExpByCompany = new Map(
    sourceExp.map((e) => [normalizeText(e.company), e])
  );
  let finalExp: ResumeExperience[] = tailored.experience ?? [];
  if (sourceExp.length > 0) {
    const expIssues: string[] = [];
    if (finalExp.length !== sourceExp.length) {
      expIssues.push(`count_mismatch:${finalExp.length}!=${sourceExp.length}`);
    } else {
      const checkedExp: ResumeExperience[] = [];
      for (const entry of finalExp) {
        const master = sourceExpByCompany.get(normalizeText(entry.company));
        if (!master) {
          expIssues.push(`unknown_company:${entry.company}`);
          continue;
        }
        if (normalizeText(entry.role) !== normalizeText(master.role)) {
          expIssues.push(`role_mismatch:${entry.company}`);
          continue;
        }
        if (normalizeText(entry.duration) !== normalizeText(master.duration)) {
          expIssues.push(`duration_mismatch:${entry.company}`);
          continue;
        }
        const badBulletsMetrics = findUnverifiedMetrics(
          (entry.bullets ?? []).join("\n"),
          sourceMetrics,
          sourceNormalized
        );
        if (badBulletsMetrics.length > 0) {
          issues.push(`reverted_experience_bullets:${master.company}:${badBulletsMetrics.join(",")}`);
          checkedExp.push({ ...master });
        } else {
          checkedExp.push({
            role: master.role,
            company: master.company,
            duration: master.duration,
            ...(master.location ? { location: master.location } : {}),
            bullets: entry.bullets?.length ? entry.bullets : master.bullets,
          });
        }
      }
      if (expIssues.length === 0) {
        finalExp = checkedExp;
      }
    }
    if (expIssues.length > 0) {
      issues.push(`reverted_experience:${expIssues.join(";")}`);
      finalExp = sourceExp.map((e) => ({ ...e, bullets: [...e.bullets] }));
    }
  }

  // 4. Validate projects against source projectsJson and bullet metrics
  const sourceProjects = coerceProjects(profile.projectsJson);
  const sourceProjByName = new Map(
    sourceProjects.map((p) => [normalizeText(p.name), p])
  );
  const checkedProjects: ResumeProject[] = [];
  const seenProj = new Set<string>();
  for (const proj of tailored.projects ?? []) {
    const key = normalizeText(proj.name);
    const master = sourceProjByName.get(key);
    if (!master) {
      if (proj.name?.trim()) issues.push(`removed_unknown_project:${proj.name.trim()}`);
      continue;
    }
    if (seenProj.has(key)) continue;
    seenProj.add(key);

    const badMetrics = findUnverifiedMetrics(
      (proj.bullets ?? []).join("\n"),
      sourceMetrics,
      sourceNormalized
    );
    if (badMetrics.length > 0) {
      issues.push(`reverted_project_bullets:${master.name}:${badMetrics.join(",")}`);
      checkedProjects.push({ ...master, bullets: [...master.bullets] });
    } else {
      checkedProjects.push({
        name: master.name,
        tech: master.tech ?? proj.tech,
        link: master.link,
        bullets: proj.bullets?.length ? proj.bullets : [...master.bullets],
      });
    }
  }
  const finalProjects =
    checkedProjects.length > 0
      ? checkedProjects
      : sourceProjects.slice(0, 3).map((p) => ({ ...p, bullets: [...p.bullets] }));

  return {
    valid: issues.length === 0,
    issues,
    sanitized: {
      targetTitle: tailored.targetTitle,
      summary: finalSummary,
      skills: finalSkills,
      projects: finalProjects,
      experience: finalExp,
    },
  };
}
