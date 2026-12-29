// `sdk.projects` — the cross-app project spine. A Project is a user-owned
// container that gathers artifacts produced by different apps (a design from the
// design app, a doc from the docs app, a chat thread, anything stored via
// `sdk.storage`/`sdk.fs`). A ProjectLink records membership and, optionally, a
// PORTION of an artifact.
//
// The platform is portion-AGNOSTIC: for a portion link the calling app supplies
// the extracted snapshot bytes (only the app knows how to extract its own
// component/snippet), and `fragment` is an opaque, app-interpreted locator. See
// `sdk.references` for reading a link back (including cross-app).
//
// An app needs the person's grant on the namespace `projects` for all of this, and for
// `sdk.references`: without it every call is 403 `storage_not_granted`.
import type { Core, RequestOptions } from "../core/core";
import { encodeSnapshot } from "./_internal/encode";
import { withSignal } from "./_internal/request";

export type TargetKind = "object" | "file";

export type ProjectRole = "owner" | "editor" | "viewer";

/** Someone the project was shared with. An older server says `member`: it may read. */
export interface ProjectMember {
  userId: string;
  role: ProjectRole | "member";
}

/** Who may add to a project (PROTOCOL.md "Project policy"). What is left out is not set. */
export interface ProjectPolicy {
  autoCapture?: "off" | "ask" | "on";
  appContrib?: "off" | "embedded-only" | "all";
  mcpRead?: boolean;
  perApp?: Record<string, { memory?: boolean; artifacts?: boolean }>;
}

/** A project: the caller's own, or one that was shared with them. */
export interface Project {
  id: string;
  name: string;
  metadata: Record<string, unknown>;
  archived: boolean;
  /** What the caller may do in it. An older server does not say. */
  myRole?: ProjectRole;
  policy: ProjectPolicy;
  createdAt: number;
  updatedAt: number;
}

/** A membership edge: an artifact (whole, or a portion via `fragment`) in a project. */
export interface ProjectLink {
  id: string;
  projectId: string;
  targetApp: string;
  targetAppId: string | null;
  targetKind: TargetKind;
  collection: string | null;
  objectId: string | null;
  path: string | null;
  /** App-interpreted portion locator; `{}` means the whole artifact. */
  fragment: Record<string, unknown>;
  artifactType: string;
  label: string | null;
  role: string;
  addedByApp: string;
  /** True when a portion snapshot was captured at link time. */
  hasSnapshot: boolean;
  snapshotPreview: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateProjectInput {
  name: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateProjectInput {
  name?: string;
  metadata?: Record<string, unknown>;
  archived?: boolean;
  /** Only the keys named here change. Only the person may: 403 `storage_not_granted` for an app or key. */
  policy?: ProjectPolicy;
}

/** App-extracted bytes for a portion snapshot. A string is captured as UTF-8. */
export interface SnapshotInput {
  content: string | Uint8Array | ArrayBuffer;
  /** Optional human-readable preview of the captured portion (rendered on a card). */
  preview?: string;
}

export interface AddLinkInput {
  targetApp: string;
  targetAppId?: string | null;
  targetKind: TargetKind;
  /** object kind: the collection + record id in the target app's storage. */
  collection?: string;
  id?: string;
  /** file kind: the file path in the target app's `sdk.fs` workspace. */
  path?: string;
  /** App-interpreted portion locator. Omit (or `{}`) for the whole artifact. */
  fragment?: Record<string, unknown>;
  artifactType: string;
  label?: string;
  role?: string;
  /** Best-effort provenance — which app created the link. */
  addedByApp?: string;
  /** For a PORTION link, the app-extracted bytes to snapshot at link time. */
  snapshot?: SnapshotInput;
}

export interface ListProjectsOptions {
  archived?: boolean;
  signal?: AbortSignal;
}

function projectPath(id: string): string {
  return `/api/v1/projects/${encodeURIComponent(id)}`;
}

export class Projects {
  constructor(private readonly client: Core) {}

  /** Create a project. */
  create(input: CreateProjectInput): Promise<Project> {
    return this.client.request<Project>("/api/v1/projects", {
      method: "POST",
      body: { name: input.name, ...(input.metadata ? { metadata: input.metadata } : {}) },
    });
  }

  /** List the user's projects and those shared with them (active only unless `archived: true`). */
  async list(options: ListProjectsOptions = {}): Promise<Project[]> {
    const req: RequestOptions = { method: "GET" };
    if (options.archived) req.query = { archived: "1" };
    const { projects } = await this.client.request<{ projects: Project[] }>(
      "/api/v1/projects",
      withSignal(req, options.signal),
    );
    return projects;
  }

  /** Fetch one project, or null if it doesn't exist / isn't the user's. */
  async get(id: string): Promise<Project | null> {
    const { project } = await this.client.request<{ project: Project | null }>(projectPath(id), {
      method: "GET",
    });
    return project;
  }

  /** Patch a project's name/metadata/archived/policy. */
  update(id: string, patch: UpdateProjectInput): Promise<Project> {
    return this.client.request<Project>(projectPath(id), {
      method: "PATCH",
      body: patch,
    });
  }

  archive(id: string): Promise<Project> {
    return this.update(id, { archived: true });
  }

  unarchive(id: string): Promise<Project> {
    return this.update(id, { archived: false });
  }

  /** Delete a project and all its links. Returns whether a row existed. */
  async delete(id: string): Promise<boolean> {
    const { deleted } = await this.client.request<{ deleted: boolean }>(projectPath(id), {
      method: "DELETE",
    });
    return deleted;
  }

  /** List the artifacts (and portions) attached to a project. */
  async links(projectId: string): Promise<ProjectLink[]> {
    const { links } = await this.client.request<{ links: ProjectLink[] }>(
      `${projectPath(projectId)}/links`,
      { method: "GET" },
    );
    return links;
  }

  /**
   * Attach an artifact to a project. Pass `snapshot` to capture a PORTION (the
   * app extracts the component/snippet bytes itself and supplies them here);
   * omit it to link the whole artifact (resolved live).
   */
  addLink(projectId: string, input: AddLinkInput): Promise<ProjectLink> {
    const body: Record<string, unknown> = {
      targetApp: input.targetApp,
      targetKind: input.targetKind,
      artifactType: input.artifactType,
    };
    for (const key of [
      "targetAppId",
      "collection",
      "id",
      "path",
      "fragment",
      "label",
      "role",
      "addedByApp",
    ] as const) {
      if (input[key] !== undefined) body[key] = input[key];
    }
    if (input.snapshot) Object.assign(body, encodeSnapshot(input.snapshot));
    return this.client.request<ProjectLink>(`${projectPath(projectId)}/links`, {
      method: "POST",
      body,
    });
  }

  /** Detach an artifact from a project. Returns whether a row existed. */
  async removeLink(projectId: string, linkId: string): Promise<boolean> {
    const { deleted } = await this.client.request<{ deleted: boolean }>(
      `${projectPath(projectId)}/links/${encodeURIComponent(linkId)}`,
      { method: "DELETE" },
    );
    return deleted;
  }

  // ── Sharing / membership ──────────────────────────────────────────────────

  /** List a project's members (owner or a member may read). */
  async members(projectId: string): Promise<ProjectMember[]> {
    const { members } = await this.client.request<{ members: ProjectMember[] }>(
      `${projectPath(projectId)}/members`,
      { method: "GET" },
    );
    return members;
  }

  /** Share a project with a user (owner only): as a `viewer`, who may read it, unless said otherwise. */
  addMember(
    projectId: string,
    userId: string,
    role?: "editor" | "viewer",
  ): Promise<{ projectId: string } & ProjectMember> {
    return this.client.request(`${projectPath(projectId)}/members`, {
      method: "POST",
      body: { userId, role },
    });
  }

  /** Remove a member (owner only). Returns whether a row existed. */
  async removeMember(projectId: string, userId: string): Promise<boolean> {
    const { removed } = await this.client.request<{ removed: boolean }>(
      `${projectPath(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
    return removed;
  }
}
