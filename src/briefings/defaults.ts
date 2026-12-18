// The owner's remit as it is first seeded into the ledger: one briefing a day,
// Monday to Saturday, at about 7:00 AM New York time, with the sources to read,
// official first. After the seed the ledger's copy is the one that counts.
import type { BriefingDef, SourceDef } from "./types.js";

const gh = (repo: string, extra: Partial<SourceDef> = {}): SourceDef => ({
  id: `${repo.split("/")[1]}-releases`,
  label: `${repo} releases`,
  kind: "github-releases",
  url: `https://api.github.com/repos/${repo}/releases?per_page=15`,
  official: true,
  ...extra,
});

const reddit = (name: string): SourceDef => ({
  id: `reddit-${name.toLowerCase()}`,
  label: `Reddit r/${name}`,
  kind: "reddit",
  url: `https://www.reddit.com/r/${name}/top.json?t=week&limit=15`,
  official: false,
  optional: true,
});

const hn = (id: string, query: string): SourceDef => ({
  id,
  label: "Hacker News",
  kind: "hn",
  url: "https://hn.algolia.com/api/v1/search_by_date",
  official: false,
  optional: true,
  params: { query },
});

const repos = (id: string, language: string): SourceDef => ({
  id,
  label: `New ${language} repositories on GitHub`,
  kind: "github-search",
  url: `https://api.github.com/search/repositories?q=language:${language}+created:%3E{since}+stars:%3E50&sort=stars&order=desc&per_page=8`,
  official: false,
  optional: true,
});

export const DEFAULT_BRIEFINGS: BriefingDef[] = [
  {
    name: "java",
    title: "Java and Spring",
    days: [1],
    time: "07:00",
    enabled: true,
    scope:
      "JDK releases, JEPs and OpenJDK news; Spring ecosystem releases (Spring Boot, Spring Framework, Spring Security, Spring AI, Spring Cloud, Spring Data and related projects); security advisories (Oracle and OpenJDK CPUs and CVEs, Spring CVEs, and major libraries such as Jackson, Log4j, Netty and Tomcat); notable engineering posts, GitHub repositories, Reddit and Hacker News discussions, and conference news (Devoxx, JavaOne, SpringOne, Spring I/O).",
    sources: [
      { id: "inside-java", label: "inside.java", kind: "feed", url: "https://inside.java/feed.xml", official: true },
      { id: "openjdk-jeps", label: "OpenJDK JEPs", kind: "html", url: "https://openjdk.org/jeps/0", official: true },
      { id: "jdk-java-net", label: "jdk.java.net", kind: "html", url: "https://jdk.java.net/", official: true },
      { id: "oracle-cpu", label: "Oracle security alerts", kind: "html", url: "https://www.oracle.com/security-alerts/", official: true },
      { id: "jdk-versions", label: "JDK versions (endoflife.date)", kind: "eol", url: "https://endoflife.date/api/oracle-jdk.json", official: true },
      { id: "spring-blog", label: "spring.io blog", kind: "feed", url: "https://spring.io/blog.atom", official: true },
      { id: "spring-security", label: "spring.io security advisories", kind: "feed", url: "https://spring.io/security.atom", official: true },
      gh("spring-projects/spring-boot", { version: "Spring Boot" }),
      gh("spring-projects/spring-framework", { version: "Spring Framework" }),
      gh("spring-projects/spring-security"),
      gh("spring-projects/spring-ai"),
      gh("spring-cloud/spring-cloud-release"),
      gh("spring-projects/spring-data-commons"),
      {
        id: "ghsa-maven",
        label: "GitHub security advisories (Maven)",
        kind: "ghsa",
        url: "https://api.github.com/advisories?ecosystem=maven&type=reviewed&per_page=100",
        official: true,
        params: { match: "spring|jackson|log4j|netty|tomcat|openjdk" },
      },
      { id: "infoq-java", label: "InfoQ Java", kind: "feed", url: "https://feed.infoq.com/java", official: false, optional: true },
      reddit("java"),
      reddit("SpringBoot"),
      hn("hn-java", "Java OR Spring Boot"),
    ],
  },
  {
    name: "go",
    title: "Go",
    days: [2],
    time: "07:00",
    enabled: true,
    scope:
      "Language updates, point and major releases, proposals and RFCs, engineering blog posts, interesting GitHub repositories, Reddit and Hacker News discussions, conference news (GopherCon and related) and security advisories.",
    sources: [
      { id: "go-blog", label: "go.dev blog", kind: "feed", url: "https://go.dev/blog/feed.atom", official: true },
      { id: "go-release", label: "Go release history", kind: "html", url: "https://go.dev/doc/devel/release", official: true },
      { id: "go-dl", label: "go.dev/dl", kind: "go-dl", url: "https://go.dev/dl/?mode=json", official: true, version: "Go stable" },
      {
        id: "go-proposals",
        label: "golang/go accepted proposals",
        kind: "github-issues",
        url: "https://api.github.com/repos/golang/go/issues?labels=Proposal-Accepted&state=all&sort=updated&direction=desc&per_page=15",
        official: true,
      },
      { id: "go-vuln", label: "pkg.go.dev/vuln", kind: "html", url: "https://pkg.go.dev/vuln/list", official: true },
      {
        id: "ghsa-go",
        label: "GitHub security advisories (Go)",
        kind: "ghsa",
        url: "https://api.github.com/advisories?ecosystem=go&type=reviewed&per_page=30",
        official: true,
      },
      reddit("golang"),
      hn("hn-go", "golang"),
      repos("repos-go", "go"),
    ],
  },
  {
    name: "rust",
    title: "Rust",
    days: [3],
    time: "07:00",
    enabled: true,
    scope:
      "Language updates, releases, RFCs, engineering blog posts, interesting GitHub repositories, Reddit and Hacker News discussions, conference news (RustConf and related) and security advisories.",
    sources: [
      { id: "rust-blog", label: "Rust blog", kind: "feed", url: "https://blog.rust-lang.org/feed.xml", official: true },
      { id: "inside-rust", label: "Inside Rust", kind: "feed", url: "https://blog.rust-lang.org/inside-rust/feed.xml", official: true },
      { id: "twir", label: "This Week in Rust", kind: "feed", url: "https://this-week-in-rust.org/rss.xml", official: true },
      { id: "rust-stable", label: "Rust stable manifest", kind: "rust-manifest", url: "https://static.rust-lang.org/dist/channel-rust-stable.toml", official: true, version: "Rust stable" },
      gh("rust-lang/rust"),
      {
        id: "rust-rfcs",
        label: "rust-lang/rfcs",
        kind: "github-issues",
        url: "https://api.github.com/repos/rust-lang/rfcs/pulls?state=all&sort=updated&direction=desc&per_page=15",
        official: true,
      },
      { id: "rustsec", label: "RustSec", kind: "feed", url: "https://rustsec.org/feed.xml", official: true },
      reddit("rust"),
      hn("hn-rust", "Rust language"),
      repos("repos-rust", "rust"),
    ],
  },
  {
    name: "claude-code",
    title: "Claude Code",
    days: [4],
    time: "07:00",
    enabled: true,
    scope:
      "What is new since the last briefing, for people who use the command line every day: commands, flags, configuration, MCP, hooks, skills, plugins, authentication, models and breaking changes. Desktop, app or IDE updates only when they change how command-line users work.",
    sources: [
      gh("anthropics/claude-code", { version: "Claude Code" }),
      { id: "claude-docs-changelog", label: "Claude Code docs changelog", kind: "html", url: "https://code.claude.com/docs/en/changelog", official: true },
    ],
  },
  {
    name: "grok",
    title: "Grok Build and Grok Bot",
    days: [5],
    time: "07:00",
    enabled: true,
    scope:
      "What is new over the past week for Grok Build (formerly Cursor; always call it Grok Build) and Grok Bot. Grok Bot: lead with the official changelog; use other sources only for what it does not cover. Grok Build: the official changelog and blog, desktop version movement, forum staff notes for notable fixes, and status incidents.",
    sources: [
      { id: "xai-bot-changelog", label: "x.ai Grok Bot changelog", kind: "html", url: "https://x.ai/changelog/bot", official: true, optional: true },
      { id: "grok-bot-changelog", label: "Grok Bot release notes", kind: "feed", url: "https://grok.com/product/bot/changelog/rss.xml", official: true },
      { id: "grok-bot-cask", label: "Grok Bot desktop app (Homebrew)", kind: "cask", url: "https://formulae.brew.sh/api/cask/grok-bot.json", official: true, version: "Grok Bot desktop app" },
      { id: "grok-build-changelog", label: "Grok Build release notes", kind: "feed", url: "https://grok.com/product/build/changelog/rss.xml", official: true },
      { id: "cursor-changelog", label: "Grok Build changelog (cursor.com)", kind: "feed", url: "https://cursor.com/changelog/rss.xml", official: true },
      { id: "cursor-blog", label: "Grok Build blog", kind: "html", url: "https://cursor.com/blog", official: true },
      { id: "grok-build-cask", label: "Grok Build (Homebrew)", kind: "cask", url: "https://formulae.brew.sh/api/cask/grok-build.json", official: true, version: "Grok Build" },
      { id: "grok-build-app-cask", label: "Grok Build app (Homebrew)", kind: "cask", url: "https://formulae.brew.sh/api/cask/grok-build-app.json", official: true, version: "Grok Build app" },
      { id: "cursor-status", label: "Grok Build status", kind: "feed", url: "https://status.cursor.com/history.rss", official: true },
      { id: "cursor-forum", label: "Grok Build forum", kind: "discourse", url: "https://forum.cursor.com/latest.json", official: false, optional: true },
    ],
  },
  {
    name: "codex",
    title: "OpenAI Codex",
    days: [6],
    time: "07:00",
    enabled: true,
    scope:
      "What is new since the last briefing, for people who use the command line every day: commands, flags, configuration, models, authentication, MCP, sandboxing, breaking changes and openai/codex releases. App, IDE or desktop updates only when they matter to command-line users.",
    sources: [
      gh("openai/codex", { version: "Codex CLI" }),
      { id: "codex-changelog", label: "Codex changelog", kind: "html", url: "https://developers.openai.com/codex/changelog", official: true },
    ],
  },
];
