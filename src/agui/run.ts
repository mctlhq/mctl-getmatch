// One free-text edit as an AG-UI run: steps while the model works, then the new
// surface as an A2UI activity and the model's one-line reply.
//
// Access control, limits and applying the edit stay with the caller; this
// module only turns progress into protocol events. Everything after
// RUN_STARTED, failures included, travels in the stream.

import { EventType, PROTOCOL_VERSION, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY_TYPE, A2UI_OPERATIONS_KEY } from "./a2ui.ts";
import type { EditProgress, EditStep } from "../edit/llm.ts";

export interface RunIds {
  threadId: string;
  runId: string;
}

export interface RunOutcome {
  reply: string;
  /** A2UI messages that draw the edited surface from scratch. */
  operations: unknown[];
}

export interface RunFailure {
  code: "invalid_layout" | "edit_failed";
  message: string;
}

export async function runEdit(
  ids: RunIds,
  emit: (event: BaseEvent) => void,
  edit: (onStep: EditProgress) => Promise<RunOutcome>,
  describe: (err: unknown) => RunFailure,
): Promise<void> {
  const send = (type: EventType, fields: Record<string, unknown>) => emit({ type, ...fields } as BaseEvent);
  let open: EditStep | null = null;
  const closeStep = () => {
    if (open) send(EventType.STEP_FINISHED, { stepName: open });
    open = null;
  };
  send(EventType.RUN_STARTED, { ...ids, protocolVersion: PROTOCOL_VERSION });
  let outcome: RunOutcome;
  try {
    outcome = await edit((step) => {
      closeStep();
      open = step;
      send(EventType.STEP_STARTED, { stepName: step });
    });
  } catch (err) {
    // The open step stays open: it did not finish.
    send(EventType.RUN_ERROR, { ...describe(err) });
    return;
  }
  closeStep();
  send(EventType.ACTIVITY_SNAPSHOT, {
    messageId: `a2ui-surface-${ids.runId}`,
    activityType: A2UI_ACTIVITY_TYPE,
    content: { [A2UI_OPERATIONS_KEY]: outcome.operations },
    replace: true,
  });
  const messageId = `reply-${ids.runId}`;
  send(EventType.TEXT_MESSAGE_START, { messageId, role: "assistant" });
  // A delta must not be empty.
  send(EventType.TEXT_MESSAGE_CONTENT, { messageId, delta: outcome.reply || "Updated." });
  send(EventType.TEXT_MESSAGE_END, { messageId });
  send(EventType.RUN_FINISHED, { ...ids });
}
