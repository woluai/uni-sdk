// `sdk.appAccess` — what the person has let each app do (PROTOCOL.md §Access).
// For Wolu's own clients, which act as the person: an app never approves itself,
// it asks by signing in with `scope`.
import type { Core } from "../core/core";
import type { AccessScope, ItemType } from "./declare";

export interface AppApproval {
  app: string;
  name: string;
  scopes: AccessScope[];
  /** A plugin's as approved, an app's from the registry. */
  itemTypes: ItemType[];
  /** Epoch milliseconds. */
  approvedAt: number;
}

export class AppAccess {
  constructor(private readonly client: Core) {}

  /** The apps allowed now. */
  list(): Promise<AppApproval[]> {
    return this.client.request<AppApproval[]>("/api/v1/app-access");
  }

  /** Allow `app` exactly these scopes, replacing what it had. `itemTypes` is for plugins (`plugins/<id>`). */
  approve(
    app: string,
    scopes: readonly AccessScope[],
    options: { itemTypes?: ItemType[] } = {},
  ): Promise<AppApproval> {
    return this.client.request<AppApproval>(`/api/v1/app-access/${encodeURIComponent(app)}`, {
      method: "PUT",
      body: { scopes, ...options },
    });
  }

  /** Nothing of the app works after this, its own data included, until approved again. */
  async turnOff(app: string): Promise<void> {
    await this.client.request(`/api/v1/app-access/${encodeURIComponent(app)}`, {
      method: "DELETE",
    });
  }
}
