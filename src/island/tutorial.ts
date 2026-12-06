import { Bridge } from "../core/bridge";
import { State } from "../core/state";

export type TutorialStep = "island" | "completion" | "reminder" | "choose";
export type TutorialDestination = "tasks" | "spotify" | "agents";

export interface TutorialHost {
  alert(view: "tutorial"): void;
  collapse(): void;
  openTutorialDestination(destination: TutorialDestination): void;
}

type IslandStatus = Pick<typeof State, "mode" | "view" | "paused" | "pendingApproval" | "isPinned">;

export function canStartTutorial(status: IslandStatus): boolean {
  if (status.paused || status.pendingApproval) return false;
  return status.view === "tutorial" || (!status.isPinned && (status.mode !== "expanded"
    || ["overview", "empty"].includes(status.view)));
}

const NEXT: Record<Exclude<TutorialStep, "choose">, TutorialStep> = {
  island: "completion",
  completion: "reminder",
  reminder: "choose",
};

export class TutorialController {
  step: TutorialStep | null = null;
  private queued = false;
  private host: TutorialHost | null = null;
  private readonly status: () => IslandStatus;
  private readonly changed: () => void;
  private readonly save: () => Promise<unknown>;

  constructor(
    status: () => IslandStatus = () => State,
    changed: () => void = () => State.notify(),
    save: () => Promise<unknown> = Bridge.finishTutorial,
  ) {
    this.status = status;
    this.changed = changed;
    this.save = save;
  }

  get requested(): boolean {
    return this.queued;
  }

  request() {
    this.queued = true;
  }

  tryOpen(host: TutorialHost): boolean {
    if (!this.queued || !canStartTutorial(this.status())) return false;
    this.queued = false;
    this.host = host;
    this.step = "island";
    host.alert("tutorial");
    this.changed();
    return true;
  }

  dockMoved() {
    if (this.step === "island") this.next();
  }

  tryClosing() {
    if (this.step === "island" && !this.status().pendingApproval) this.host?.collapse();
  }

  next() {
    if (!this.step || this.step === "choose" || this.status().pendingApproval) return;
    this.step = NEXT[this.step];
    this.changed();
  }

  exit(destination?: TutorialDestination) {
    if (!this.step || this.status().pendingApproval) return;
    this.step = null;
    this.queued = false;
    const host = this.host;
    this.host = null;
    void this.save();
    this.changed();
    if (destination) host?.openTutorialDestination(destination);
    else host?.collapse();
  }
}

export const Tutorial = new TutorialController();
