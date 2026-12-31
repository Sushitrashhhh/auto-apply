import {
  coerceExperienceList,
  coerceProjectList,
  normalizeHref,
  parseAchievementsFromRaw,
  parseCategorizedSkillsFromRaw,
  parseEducation,
  splitExperienceDurationAndMode,
  stripProtocolForDisplay,
  type ProfileHeader,
  type ResumeProject,
  type TailoredResumeData,
} from "@/lib/resume-pdf";

/** Escapes special LaTeX characters safely so generated .tex compiles cleanly in Overleaf/pdflatex. */
export function escapeTex(str: string | null | undefined): string {
  return (str ?? "")
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/&/g, "\\&")
    .replace(/%/g, "\\%")
    .replace(/\$/g, "\\$")
    .replace(/#/g, "\\#")
    .replace(/_/g, "\\_")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}");
}

function escapeHrefTex(url: string): string {
  return url.trim().replace(/%/g, "\\%").replace(/#/g, "\\#");
}

/**
 * Generates a clean, commented, Overleaf-ready Jake's-Resume LaTeX (.tex) document
 * from the candidate's MasterProfile and a JD-tailored Resume payload.
 * Easy to modify manually and compile with pdflatex / Overleaf.
 */
export function buildResumeTex(
  profile: ProfileHeader,
  tailored: TailoredResumeData
): string {
  const contactParts: string[] = [];
  if (profile.phone?.trim()) {
    contactParts.push(`\\small ${escapeTex(profile.phone.trim())}`);
  }
  if (profile.email?.trim()) {
    const email = profile.email.trim();
    contactParts.push(
      `\\href{mailto:${escapeHrefTex(email)}}{\\underline{${escapeTex(email)}}}`
    );
  }
  if (profile.linkedin?.trim()) {
    const href = normalizeHref(profile.linkedin);
    contactParts.push(
      `\\href{${escapeHrefTex(href)}}{\\underline{${escapeTex(stripProtocolForDisplay(profile.linkedin))}}}`
    );
  }
  if (profile.github?.trim()) {
    const href = normalizeHref(profile.github);
    contactParts.push(
      `\\href{${escapeHrefTex(href)}}{\\underline{${escapeTex(stripProtocolForDisplay(profile.github))}}}`
    );
  }
  if (profile.portfolio?.trim()) {
    const href = normalizeHref(profile.portfolio);
    contactParts.push(
      `\\href{${escapeHrefTex(href)}}{\\underline{${escapeTex(stripProtocolForDisplay(profile.portfolio))}}}`
    );
  }

  const edu = parseEducation(profile.education, profile.location);
  const eduSection = edu
    ? [
        "% ---------- EDUCATION ----------",
        "\\section{Education}",
        "  \\resumeSubHeadingListStart",
        `    \\resumeSubheading`,
        `      {${escapeTex(edu.school)}}{${escapeTex(edu.schoolLocation)}}`,
        `      {${escapeTex(edu.degree)}}{${escapeTex(edu.dates)}}`,
        "  \\resumeSubHeadingListEnd",
      ].join("\n")
    : "";

  const fallbackExp = coerceExperienceList(profile.experienceJson);
  const effectiveExp =
    tailored.experience && tailored.experience.length > 0
      ? tailored.experience
      : fallbackExp;
  const expSection = effectiveExp.length
    ? [
        "% ---------- EXPERIENCE ----------",
        "\\section{Experience}",
        "  \\resumeSubHeadingListStart",
        ...effectiveExp.map((exp) => {
          const { dates, mode } = splitExperienceDurationAndMode(exp.duration ?? "");
          const loc = exp.location?.trim() || mode || "";
          const bullets = (exp.bullets ?? [])
            .map((b) => `        \\resumeItem{${escapeTex(b)}}`)
            .join("\n");
          return [
            `    \\resumeSubheading`,
            `      {${escapeTex(exp.company)}}{${escapeTex(loc)}}`,
            `      {${escapeTex(exp.role)}}{${escapeTex(dates)}}`,
            "      \\resumeItemListStart",
            bullets,
            "      \\resumeItemListEnd",
          ].join("\n");
        }),
        "  \\resumeSubHeadingListEnd",
      ].join("\n")
    : "";

  const fallbackProjs = coerceProjectList(profile.projectsJson);
  const fallbackByName = new Map(fallbackProjs.map((p) => [p.name.toLowerCase(), p]));
  const effectiveProjs: ResumeProject[] = [];
  const seenProj = new Set<string>();
  for (const p of [...(tailored.projects ?? []), ...fallbackProjs]) {
    const key = p.name.toLowerCase();
    if (seenProj.has(key)) continue;
    seenProj.add(key);
    const orig = fallbackByName.get(key);
    effectiveProjs.push({
      ...p,
      tech: orig?.tech ?? p.tech,
      link: orig?.link,
      bullets: p.bullets?.length ? p.bullets : (orig?.bullets ?? []),
    });
    if (effectiveProjs.length >= 3) break;
  }
  const projSection = effectiveProjs.length
    ? [
        "% ---------- PROJECTS ----------",
        "\\section{Projects}",
        "  \\resumeSubHeadingListStart",
        ...effectiveProjs.map((p) => {
          const linkLabel = p.link
            ? /github\.com/i.test(p.link)
              ? "GitHub"
              : "Live"
            : "";
          const right = p.link
            ? `\\href{${escapeHrefTex(normalizeHref(p.link))}}{\\underline{${linkLabel}}}`
            : "";
          const heading = p.tech
            ? `\\textbf{${escapeTex(p.name)}} $|$ \\emph{${escapeTex(p.tech)}}`
            : `\\textbf{${escapeTex(p.name)}}`;
          const bullets = (p.bullets ?? [])
            .map((b) => `        \\resumeItem{${escapeTex(b)}}`)
            .join("\n");
          return [
            `    \\resumeProjectHeading{${heading}}{${right}}`,
            "      \\resumeItemListStart",
            bullets,
            "      \\resumeItemListEnd",
          ].join("\n");
        }),
        "  \\resumeSubHeadingListEnd",
      ].join("\n")
    : "";

  const categorizedSkills = parseCategorizedSkillsFromRaw(
    profile.rawResumeText,
    tailored.skills ?? []
  );
  const skillLines =
    categorizedSkills.length > 0
      ? categorizedSkills.map(
          (c) => `     \\textbf{${escapeTex(c.category)}}{: ${escapeTex(c.items.join(", "))}} \\\\`
        )
      : tailored.skills?.length
        ? [`     \\textbf{Technical Skills}{: ${escapeTex(tailored.skills.join(", "))}} \\\\`]
        : [];
  const skillsSection = skillLines.length
    ? [
        "% ---------- TECHNICAL SKILLS ----------",
        "\\section{Technical Skills}",
        " \\begin{itemize}[leftmargin=0.15in, label={}]",
        "    \\small{\\item{",
        ...skillLines,
        "    }}",
        " \\end{itemize}",
      ].join("\n")
    : "";

  const achievements = parseAchievementsFromRaw(profile.rawResumeText);
  const achSection = achievements.length
    ? [
        "% ---------- ACHIEVEMENTS ----------",
        "\\section{Achievements}",
        "  \\resumeItemListStart",
        ...achievements.map((a) =>
          a.title
            ? `    \\resumeItem{\\textbf{${escapeTex(a.title)}:} ${escapeTex(a.detail)}}`
            : `    \\resumeItem{${escapeTex(a.detail)}}`
        ),
        "  \\resumeItemListEnd",
      ].join("\n")
    : "";

  return `% Target Role: ${tailored.targetTitle.replace(/[\r\n]+/g, " ")}
% Generated from MasterProfile — edit freely and compile with pdflatex or Overleaf.
\\documentclass[letterpaper,11pt]{article}

\\usepackage{latexsym}
\\usepackage[empty]{fullpage}
\\usepackage{titlesec}
\\usepackage{marvosym}
\\usepackage[usenames,dvipsnames]{color}
\\usepackage{verbatim}
\\usepackage{enumitem}
\\usepackage[hidelinks]{hyperref}
\\usepackage{fancyhdr}
\\usepackage[english]{babel}
\\usepackage{tabularx}
\\usepackage[a4paper, margin=0.45in]{geometry}

\\pagestyle{fancy}
\\fancyhf{}
\\fancyfoot{}
\\renewcommand{\\headrulewidth}{0pt}
\\renewcommand{\\footrulewidth}{0pt}

\\urlstyle{same}
\\raggedbottom
\\raggedright
\\setlength{\\tabcolsep}{0in}

\\titleformat{\\section}{
  \\vspace{-4pt}\\scshape\\raggedright\\large\\bfseries
}{}{0em}{}[\\color{black}\\titlerule \\vspace{-5pt}]

\\newcommand{\\resumeItem}[1]{\\item\\small{{#1 \\vspace{-2pt}}}}
\\newcommand{\\resumeSubheading}[4]{
  \\vspace{-2pt}\\item
    \\begin{tabular*}{0.99\\textwidth}[t]{l@{\\extracolsep{\\fill}}r}
      \\textbf{#1} & #2 \\\\
      \\textit{\\small#3} & \\textit{\\small #4} \\\\
    \\end{tabular*}\\vspace{-6pt}
}
\\newcommand{\\resumeProjectHeading}[2]{
    \\item
    \\begin{tabular*}{0.99\\textwidth}{l@{\\extracolsep{\\fill}}r}
      \\small#1 & #2 \\\\
    \\end{tabular*}\\vspace{-6pt}
}
\\newcommand{\\resumeSubHeadingListStart}{\\begin{itemize}[leftmargin=0.05in, label={}]}
\\newcommand{\\resumeSubHeadingListEnd}{\\end{itemize}}
\\newcommand{\\resumeItemListStart}{\\begin{itemize}[leftmargin=0.18in]}
\\newcommand{\\resumeItemListEnd}{\\end{itemize}\\vspace{-4pt}}

\\begin{document}

% ---------- HEADING ----------
\\begin{center}
    \\textbf{\\Huge ${escapeTex(profile.fullName)}} \\\\ \\vspace{3pt}
    ${contactParts.join(" $|$ ")}
\\end{center}

${[eduSection, expSection, projSection, skillsSection, achSection].filter(Boolean).join("\n\n")}

\\end{document}
`;
}
