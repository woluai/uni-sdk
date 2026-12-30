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
// An item (`sdk.items`) is added by its `ItemRef` alone, and every link that
// names one carries it back: open a link through `link.item`.
import type { Core, RequestOptions } from "../core/core";
import { encodeSnapshot } from "./_internal/encode";
import { withSignal } from "./_internal/request";
import type { ItemRef } from "./itemRef";

export type TargetKind = "object" | "file";

/** A user-owned project container. */
export interface Project {
  id: string;
  name: string;
  metadata: Record<string, unknown>;
  archived: boolean;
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
  /**
   * The item linked, to read or open through `sdk.items`: set for every record
   * of a declared type, however it was added. Null for a file. A link added by
   * item has `collection: null`. Opening may fail (`item_not_found`) when the
   * item was deleted or isn't shared with the person any more.
   */
  item: ItemRef | null;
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
  /** Naming an item is the other form, `AddItemLinkInput`. */
  item?: never;
}

/**
 * Add an item by its address: the server finds the rest. None of
 * `AddLinkInput`'s other fields go with it. The whole item is linked, so
 * `item.fragment` is not kept.
 */
export type AddItemLinkInput = {
  item: ItemRef;
  /** Kept with the link, and all that shows of it once the item can't be read. */
  label?: string;
  role?: string;
} & Partial<Record<Exclude<keyof AddLinkInput, "item" | "label" | "role">, never>>;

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

  /** List the user's projects (active only unless `archived: true`). */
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

  /** Patch a project's name/metadata/archived. */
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
   * Add an item to a project (`{ item }`), for the project's owner. Adding one
   * that is already there returns its link. Fails with `item_not_found` when the
   * person can't read the item; an app also needs `projects`.
   *
   * Or attach a file or a portion (`{ targetApp, targetKind, … }`): pass
   * `snapshot` to capture a PORTION (the app extracts the component/snippet bytes
   * itself and supplies them here); omit it to link the whole artifact.
   */
  addLink(projectId: string, input: AddLinkInput | AddItemLinkInput): Promise<ProjectLink> {
    const path = `${projectPath(projectId)}/links`;
    if (input.item) {
      const { app, type, id, workspaceId } = input.item;
      const { label, role } = input;
      return this.client.request<ProjectLink>(path, {
        method: "POST",
        body: {
          item: { app, type, id, workspaceId },
          ...(label !== undefined && { label }),
          ...(role !== undefined && { role }),
        },
      });
    }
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
    return this.client.request<ProjectLink>(path, { method: "POST", body });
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
  async members(projectId: string): Promise<Array<{ userId: string; role: string }>> {
    const { members } = await this.client.request<{
      members: Array<{ userId: string; role: string }>;
    }>(`${projectPath(projectId)}/members`, { method: "GET" });
    return members;
  }

  /** Share a project with a user (owner only). */
  addMember(
    projectId: string,
    userId: string,
    role = "member",
  ): Promise<{ projectId: string; userId: string; role: string }> {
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
