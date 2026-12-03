import { ProjectStore } from "../core/store.ts";
import type { NoticeIndex } from "../core/notices.ts";
import { JobSupervisor } from "../core/jobs.ts";
import {
  API_VERSION,
  RESOURCE_POLICY_HASH,
  catalog,
  catalogFor,
  execute,
} from "../core/command/registry.ts";
import type { Principal } from "../core/command/registry.ts";
import { browserScopes, cliScopes } from "../core/command/registry.ts";
import { RESOURCE_POLICY } from "../core/command/policy.ts";
import { ownershipMode } from "../core/process/owner.ts";

// Browser and CLI credentials are separate; agent principals come from tokens.
export const principals = {
  "browser-ui": { id: "browser-ui" as const, scopes: browserScopes() },
  "local-client": { id: "local-client" as const, scopes: cliScopes() },
} satisfies Record<"browser-ui" | "local-client", Principal>;

export class CreativeAPI {
  readonly store: ProjectStore;
  readonly queue: JobSupervisor;
  readonly recoveryHome: string | undefined;
  readonly comfyUrl: string | undefined;
  readonly kaggle: { cli: string; username: string } | undefined;
  readonly notices: NoticeIndex | undefined;
  constructor(
    store: ProjectStore,
    options: {
      recoveryHome?: string;
      comfyUrl?: string;
      kaggle?: { cli: string; username: string };
      notices?: NoticeIndex;
    } = {},
  ) {
    this.store = store;
    this.queue = new JobSupervisor(store);
    this.recoveryHome = options.recoveryHome;
    this.comfyUrl = options.comfyUrl;
    this.kaggle = options.kaggle;
    this.notices = options.notices;
  }
  // With a principal, what it may call and what is withheld from it; without one, everything.
  catalog(principal?: Principal) {
    return {
      apiVersion: API_VERSION,
      service: "yamakan",
      // How media workers are owned on this host; only Windows is qualified.
      processOwnership: ownershipMode(),
      // Only enforced limits are advertised; candidates are unqualified targets.
      resourcePolicy: {
        policy: RESOURCE_POLICY.policy,
        enforced: RESOURCE_POLICY.enforced,
        hash: RESOURCE_POLICY_HASH,
      },
      ...(principal ? catalogFor(principal) : { tools: catalog() }),
      assetImport: {
        method: "POST",
        path: "/api/v1/projects/{id}/assets",
        body: "raw media bytes",
        nameHeader: "X-Asset-Name",
        maxBytes: RESOURCE_POLICY.enforced.assetImportBytes,
      },
    };
  }
  execute(
    name: unknown,
    args: unknown,
    principal: Principal,
    requestId?: string,
    signal?: AbortSignal,
  ) {
    return execute(
      {
        store: this.store,
        queue: this.queue,
        principal,
        requestId,
        signal,
        recoveryHome: this.recoveryHome,
        comfyUrl: this.comfyUrl,
        kaggle: this.kaggle,
        notices: this.notices,
      },
      name,
      args,
    );
  }
  async call(
    name: unknown,
    args: unknown,
    principal: Principal = principals["local-client"],
    requestId?: string,
  ) {
    return (await this.execute(name, args, principal, requestId)).result;
  }
}
