import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import type { IssueDetail } from "../types/controller.js";
import type {
  AddCommentInput,
  AddLinkInput,
  CreateIssueInput,
  ExternalLink,
  ExternalLinkKind,
  IssueComment,
  IssueExportBundle,
  IssueRecord,
  ListIssuesFilter,
  UpdateIssueInput,
} from "../types/issues.js";
import type { BatonStore } from "../types/store.js";

function validatedTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new Error("Issue title must be non-empty");
  return trimmed;
}

function formatList(values: string[]): string {
  return values.length ? values.join(", ") : "none";
}

function formatLink(link: ExternalLink): string {
  const label = (link.title ?? link.externalId).replace(/[\r\n]+/g, " ").replace(/[\\[\]]/g, "\\$&");
  const url = link.url?.replace(/[\s<>\\]/g, (character) => encodeURIComponent(character));
  const reference = url ? `[${label}](<${url}>)` : label;
  return `- ${reference} (${link.kind}, ${link.externalId})`;
}

export class IssueService {
  constructor(private readonly store: BatonStore) {}

  create(input: CreateIssueInput): IssueRecord {
    const { links, ...fields } = input;
    const issue = this.store.createIssue({ ...fields, title: validatedTitle(input.title) });
    for (const link of links ?? []) this.addLink({ ...link, issueNumber: issue.number });
    this.appendEvent(issue.number, "Issue created", input.createdBy);
    return issue;
  }

  get(issueNumber: number): IssueRecord | null {
    return this.store.getIssue(issueNumber);
  }

  getDetail(issueNumber: number): IssueDetail | null {
    const issue = this.get(issueNumber);
    if (!issue) return null;
    return {
      issue,
      comments: this.store.listComments(issueNumber),
      links: this.store.listLinks(issueNumber),
      runs: this.store.listRuns({ issueNumber }),
    };
  }

  list(filter?: ListIssuesFilter): IssueRecord[] {
    return this.store.listIssues(filter);
  }

  update(issueNumber: number, input: UpdateIssueInput): IssueRecord | null {
    const current = this.get(issueNumber);
    if (!current) return null;
    const title = input.title === undefined ? undefined : validatedTitle(input.title);
    const updated = this.store.updateIssue(issueNumber, { ...input, title });
    if (!updated) return null;

    const changes: string[] = [];
    if (current.state !== updated.state) changes.push(`State changed from ${current.state} to ${updated.state}`);
    if (!sameItems(current.labels, updated.labels)) {
      changes.push(`Labels changed from ${formatList(current.labels)} to ${formatList(updated.labels)}`);
    }
    if (!sameItems(current.assignees, updated.assignees)) {
      changes.push(`Assignees changed from ${formatList(current.assignees)} to ${formatList(updated.assignees)}`);
    }
    if (changes.length) this.appendEvent(issueNumber, changes.join(". ") + ".", input.actor);
    return updated;
  }

  private appendEvent(issueNumber: number, body: string, actor?: string): void {
    this.addComment({
      issueNumber, authorType: "system", authorId: "system", authorName: "Baton",
      kind: "event", body, meta: actor ? { actor } : {},
    });
  }

  addComment(input: AddCommentInput): IssueComment {
    return this.store.addComment(input);
  }

  addLink(input: AddLinkInput): ExternalLink {
    return this.store.addLink(input);
  }

  findByLink(kind: ExternalLinkKind, externalId: string): IssueRecord | null {
    return this.store.findIssueByLink(kind, externalId);
  }

  exportBundle(): IssueExportBundle {
    return this.store.exportIssues();
  }

  importBundle(bundle: IssueExportBundle): { imported: number; skipped: number } {
    return this.store.importIssues(bundle);
  }

  async exportMarkdownDir(dirPath: string): Promise<string[]> {
    const directory = resolve(dirPath);
    await mkdir(directory, { recursive: true });
    const paths: string[] = [];
    for (const { issue, links, comments } of this.exportBundle().issues) {
      const { body, ...metadata } = issue;
      const slug = issue.title.normalize("NFKD").toLowerCase()
        .replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-")
        .slice(0, 80).replace(/^-+|-+$/g, "") || "issue";
      const path = join(directory, `${String(issue.number).padStart(4, "0")}-${slug}.md`);
      const sections = [`---\n${stringify(metadata).trimEnd()}\n---`];
      if (body.trim()) sections.push(body.trim());
      sections.push("## External Links", links.map(formatLink).join("\n") || "None.");
      sections.push("## Comments");
      for (const comment of comments) {
        const author = comment.authorName.replace(/[\r\n]+/g, " ");
        sections.push(`### ${author} · ${comment.kind} · ${comment.createdAt}\n\n${comment.body}`);
      }
      if (!comments.length) sections.push("None.");
      await writeFile(path, sections.join("\n\n") + "\n", "utf8");
      paths.push(path);
    }
    return paths;
  }
}

function sameItems(before: string[], after: string[]): boolean {
  const previous = new Set(before);
  return before.length === after.length && after.every((value) => previous.has(value));
}
