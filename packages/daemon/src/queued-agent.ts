// pi's `Agent` with one waiting message taken out of its queues (POLISH-244). pi keeps its steering and follow-up
// queues private and has no call to drop one message; this subclass mirrors both queues through the public calls that
// fill and empty them, and drops one by emptying the queue and filling it again without it. The vendored pi stays as
// upstream has it (`packages/pi-agent-core/UPSTREAM.md`).
import { Agent } from "@mariozechner/pi-agent-core";
import type { AgentMessage } from "@mariozechner/pi-agent-core";

export class QueuedAgent extends Agent {
  /** What pi's queues hold, in order, as far as the calls below tell. */
  private readonly steeringMirror: AgentMessage[] = [];
  private readonly followUpMirror: AgentMessage[] = [];

  override steer(message: AgentMessage): void {
    super.steer(message);
    this.steeringMirror.push(message);
  }

  override followUp(message: AgentMessage): void {
    super.followUp(message);
    this.followUpMirror.push(message);
  }

  override clearSteeringQueue(): void {
    super.clearSteeringQueue();
    this.steeringMirror.length = 0;
  }

  override clearFollowUpQueue(): void {
    super.clearFollowUpQueue();
    this.followUpMirror.length = 0;
  }

  /**
   * The owner's listener calls it at every `message_start`: pi takes a queued message out of its queue right before it
   * emits that event, with no wait for anything outside the process in between (only microtasks: `agent-loop.ts`
   * `runLoop`, `Agent.continue`). Not a listener of its own: one more awaited listener would delay every event.
   */
  taken(message: AgentMessage): void {
    dropFrom(this.steeringMirror, message);
    dropFrom(this.followUpMirror, message);
  }

  /**
   * Takes `message` out of the steering or follow-up queue: true when it was there. The others keep their order.
   * Call it only at the start of a task (a timer, an I/O callback), never from a microtask: between pi taking a message
   * from its queue and its `message_start` only microtasks run, so at a task's start the mirror is exact.
   */
  removeQueued(message: AgentMessage): boolean {
    if (this.steeringMirror.includes(message)) {
      const rest = this.steeringMirror.filter((m) => m !== message);
      this.clearSteeringQueue();
      for (const m of rest) this.steer(m);
      return true;
    }
    if (this.followUpMirror.includes(message)) {
      const rest = this.followUpMirror.filter((m) => m !== message);
      this.clearFollowUpQueue();
      for (const m of rest) this.followUp(m);
      return true;
    }
    return false;
  }
}

function dropFrom(list: AgentMessage[], message: AgentMessage): void {
  const at = list.indexOf(message);
  if (at >= 0) list.splice(at, 1);
}
